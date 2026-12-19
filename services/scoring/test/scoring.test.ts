import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import type { Express } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { buckets, queues, ResultRowV1, type EventType } from '@ph/contracts';
import { computeNormalisation, normalise, rankMerit, scoreSheet, selectCandidates, type AnswerKeyEntry, type NormalisationParams } from '@ph/domain';
import {
  applyEvent, clock, closeQueues, closeRedis, createApp, createLogger, faults, finishApp, getRedis, mulberry32, queue, s3, signToken,
} from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi } from '../src/api';
import { handlers } from '../src/handlers';
import { chunkJobId, processChunk, runChunkJob } from '../src/saga';
import { tickPublication } from '../src/publication';
import { checkInvariants } from '../src/invariants';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let app: Express;

const bearer = (claims: Parameters<typeof signToken>[0]) => `Bearer ${signToken(claims)}`;
const expert = bearer({ sub: 'staff-expert', role: 'expert' });
const controller = bearer({ sub: 'staff-controller', role: 'controller' });
const ops = bearer({ sub: 'staff-ops', role: 'ops' });
const helpdesk = bearer({ sub: 'staff-helpdesk', role: 'helpdesk' });
const cand = (candidateId: string) => bearer({ sub: `u-${candidateId}`, role: 'candidate', candidateId });

// ---------- fixtures ----------
const L = ['A', 'B', 'C', 'D'];
const Q = 150;
const baseKey = (): AnswerKeyEntry[] => Array.from({ length: Q }, (_, i) => ({ q: i + 1, correct: [L[(i + 1) % 4]], dropped: false }));
const withChanges = (key: AnswerKeyEntry[], ch: Record<number, Partial<AnswerKeyEntry>>) => key.map((e) => (ch[e.q] ? { ...e, ...ch[e.q] } : e));
/** First `right` questions correct, the next `wrong` wrong, the rest blank. */
const answers = (key: AnswerKeyEntry[], right: number, wrong: number) =>
  key.map((e, i) => (i < right ? e.correct[0] : i < right + wrong ? L[(L.indexOf(e.correct[0]) + 1) % 4] : '-')).join('');
const randomAnswers = (key: AnswerKeyEntry[], rng: () => number) =>
  key.map((e) => { const x = rng(); return x < 0.6 ? e.correct[0] : x < 0.85 ? L[Math.floor(rng() * 4)] : '-'; }).join('');

interface Cand { id: string; shiftId: string; responses: string; dob: string; deptPrefs: string[] }

const apply = (type: EventType, payload: unknown) => applyEvent(t.db, (handlers as any)[type], fakeEvent(type, payload));
const confirm = (c: Pick<Cand, 'id' | 'dob' | 'deptPrefs'>) =>
  apply('ApplicationConfirmed', {
    candidateId: c.id, name: `Candidate ${c.id}`, dob: c.dob, phone: '9800000000', hasWhatsapp: true, submittedAt: '2026-10-01T00:00:00.000Z',
    districtPrefs: ['DT01', 'DT02', 'DT03'], deptPrefs: c.deptPrefs, needsGroundFloor: false, needsScribe: false, photoKey: 'p.svg', photoVersion: 1, feeMode: 'PAID',
  });
const capture = (sheetId: string, candidateId: string, shiftId: string, responses: string, source: 'MACHINE' | 'MANUAL' = 'MACHINE') =>
  apply('SheetCaptured', { sheetId, serial: `SER-${sheetId}`, candidateId, shiftId, responses, imageKey: `sheets/${sheetId}.svg`, sha256: `sha-${sheetId}`, source });
const postKey = (shiftId: string, status: 'PROVISIONAL' | 'FINAL', entries: AnswerKeyEntry[]) =>
  request(app).post('/keys').set('authorization', expert).send({ shiftId, status, entries });
const soon = (ms = 60_000) => new Date(clock.now().getTime() + ms).toISOString();

/** Runs every pending rescoring chunk, as the worker would. */
async function drainRuns() {
  for (;;) {
    const pending = await t.db.select().from(schema.rescoringChunks).where(eq(schema.rescoringChunks.status, 'PENDING'));
    if (pending.length === 0) return;
    for (const c of pending) await processChunk(t.db, { runId: c.runId, chunkNo: c.chunkNo });
  }
}

/** Inserts sheets directly (as if captured), for the volume tests. */
async function seedSheets(n: number, shiftId: string, key: AnswerKeyEntry[], seed: number) {
  const rng = mulberry32(seed);
  const rows = Array.from({ length: n }, (_, i) => {
    const id = `SH${String(i).padStart(5, '0')}`;
    return {
      sheetId: id, serial: `SER-${id}`, candidateId: `C${String(i).padStart(5, '0')}`, shiftId, responses: randomAnswers(key, rng),
      imageKey: `sheets/${id}.svg`, sha256: `sha-${id}`, source: 'MACHINE' as const, status: 'ACTIVE' as const, updatedAt: clock.nowIso(),
    };
  });
  for (let i = 0; i < rows.length; i += 500) await t.db.insert(schema.sheets).values(rows.slice(i, i + 500));
  return rows;
}

const S1_FINAL = (key: AnswerKeyEntry[]) => withChanges(key, { 17: { correct: ['C'] }, 42: { dropped: true }, 88: { correct: ['A', 'D'] }, 103: { correct: ['B'] } });

/** Two shifts of 12 candidates: confirmed, captured, provisional then final keys, everything scored. */
function defaultCandidates(seed = 7): Cand[] {
  const rng = mulberry32(seed);
  const key = baseKey();
  return ['S1', 'S2'].flatMap((shiftId) =>
    Array.from({ length: 12 }, (_, i) => ({
      id: `${shiftId}C${String(i + 1).padStart(2, '0')}`, shiftId, responses: randomAnswers(key, rng),
      dob: `199${i % 10}-0${1 + (i % 9)}-1${i % 10}`, deptPrefs: [`DEP0${1 + (i % 4)}`, `DEP0${2 + (i % 4)}`],
    })),
  );
}
async function setupExam(cands: Cand[], keys: Record<string, { provisional?: AnswerKeyEntry[]; final: AnswerKeyEntry[] }>, vac: Record<string, number> = { DEP01: 2, DEP02: 2, DEP03: 2, DEP04: 2, DEP05: 2 }) {
  for (const c of cands) {
    await confirm(c);
    await capture(`SH-${c.id}`, c.id, c.shiftId, c.responses);
  }
  for (const [shiftId, k] of Object.entries(keys)) if (k.provisional) await postKey(shiftId, 'PROVISIONAL', k.provisional).expect(201);
  await drainRuns();
  for (const [shiftId, k] of Object.entries(keys)) await postKey(shiftId, 'FINAL', k.final).expect(201);
  await drainRuns();
  await request(app).put('/vacancies').set('authorization', controller).send(vac).expect(200);
}
const defaultKeys = () => ({ S1: { provisional: baseKey(), final: S1_FINAL(baseKey()) }, S2: { provisional: baseKey(), final: withChanges(baseKey(), { 5: { correct: ['A'] } }) } });

const invariant = async (id: string) => (await checkInvariants(t.db)).find((x) => x.id === id)!;

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'scoring', schema, redisDb: 7,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  await s3.ensureBuckets([buckets.results]);
  const logger = createLogger('scoring-test');
  app = createApp('scoring', logger);
  app.use(buildApi(t.db));
  finishApp(app, logger);
});
beforeEach(() => t.reset());
afterAll(async () => {
  await closeQueues();
  await t.pool.end();
  await closeRedis();
});

describe('scoring: rescoring saga', () => {
  it('revised key rescoring touches every sheet once', async () => {
    const key = baseKey();
    const seeded = await seedSheets(2100, 'S1', key, 1);
    const prov = await postKey('S1', 'PROVISIONAL', key).expect(201);
    expect(prov.body.run.totalChunks).toBe(3);
    // The jobs carry only ids and have deterministic job ids, so a re-enqueue is ignored by the queue.
    expect(await queue(queues.scoringChunk).getJob(chunkJobId(prov.body.run.id, 2))).toBeTruthy();
    await drainRuns();

    const final = S1_FINAL(key);
    const fin = await postKey('S1', 'FINAL', final).expect(201);
    const runId = fin.body.run.id as string;
    // A sheet captured while the run is in flight is scored on the new key by its handler.
    const late = randomAnswers(key, mulberry32(99));
    await capture('SH-LATE', 'C-LATE', 'S1', late);
    // Chunk 0 delivered twice at once; chunk 1 redelivered after it finished.
    const both = await Promise.all([processChunk(t.db, { runId, chunkNo: 0 }), processChunk(t.db, { runId, chunkNo: 0 })]);
    expect(both.sort()).toEqual(['already-done', 'done']);
    expect(await processChunk(t.db, { runId, chunkNo: 1 })).toBe('done');
    expect(await processChunk(t.db, { runId, chunkNo: 1 })).toBe('already-done');
    expect(await processChunk(t.db, { runId, chunkNo: 2 })).toBe('done');

    const [run] = await t.db.select().from(schema.rescoringRuns).where(eq(schema.rescoringRuns.id, runId));
    expect(run).toMatchObject({ status: 'DONE', totalChunks: 3, doneChunks: 3, totalSheets: 2100 });
    const perKey = ((await t.db.execute(sql`
      select key_version_id, count(*)::int as n, count(distinct sheet_id)::int as sheets, sum(raw_q)::int as total
      from sheet_scores group by key_version_id order by key_version_id`)) as any).rows;
    const expectedTotal = [...seeded.map((s) => s.responses), late].reduce((sum, r) => sum + scoreSheet(r, final).rawQ, 0);
    expect(perKey).toEqual([
      { key_version_id: 'S1-v1', n: 2100, sheets: 2100, total: seeded.reduce((sum, s) => sum + scoreSheet(s.responses, key).rawQ, 0) },
      { key_version_id: 'S1-v2', n: 2101, sheets: 2101, total: expectedTotal },
    ]);
    expect((await invariant('scoring.scored-once')).ok).toBe(true);
    expect((await invariant('scoring.active-scored')).ok).toBe(true);
  });

  it('crash mid-rescore completes with identical totals', async () => {
    const key = baseKey();
    const seeded = await seedSheets(1500, 'S1', key, 2);
    const res = await postKey('S1', 'PROVISIONAL', key).expect(201);
    const runId = res.body.run.id as string;
    let ticks = 0;
    // The worker "dies" after its 350th sheet (in production: faults crashAfter → process.exit(137)).
    const killAt350 = async () => {
      if (++ticks >= 350) throw new Error('worker killed');
    };
    await expect(processChunk(t.db, { runId, chunkNo: 0 }, { tick: killAt350 })).rejects.toThrow('worker killed');
    const partial = Number((((await t.db.execute(sql`select count(*) as n from sheet_scores`)) as any).rows[0]).n);
    expect(partial).toBeGreaterThanOrEqual(350);
    expect(partial).toBeLessThan(1000);
    const [chunk] = await t.db.select().from(schema.rescoringChunks).where(and(eq(schema.rescoringChunks.runId, runId), eq(schema.rescoringChunks.chunkNo, 0)));
    expect(chunk.status).toBe('PENDING');
    expect((await t.db.select().from(schema.rescoringRuns))[0]).toMatchObject({ status: 'RUNNING', doneChunks: 0 });

    // Redelivered to another worker: already-scored sheets are no-ops.
    expect(await processChunk(t.db, { runId, chunkNo: 0 })).toBe('done');
    expect(await processChunk(t.db, { runId, chunkNo: 1 })).toBe('done');
    const [totals] = ((await t.db.execute(sql`
      select count(*)::int as n, count(distinct sheet_id)::int as sheets, sum(raw_q)::int as raw, sum(correct)::int as correct,
             sum(wrong)::int as wrong, sum(blank)::int as blank from sheet_scores`)) as any).rows;
    const clean = seeded.map((s) => scoreSheet(s.responses, key));
    expect(totals).toEqual({
      n: 1500, sheets: 1500,
      raw: clean.reduce((a, s) => a + s.rawQ, 0), correct: clean.reduce((a, s) => a + s.correct, 0),
      wrong: clean.reduce((a, s) => a + s.wrong, 0), blank: clean.reduce((a, s) => a + s.blank, 0),
    });
    expect((await t.db.select().from(schema.rescoringRuns))[0]).toMatchObject({ status: 'DONE', doneChunks: 2, totalChunks: 2 });
  });

  it('chunk that exhausts its retries stalls the run and blocks publication', async () => {
    const cands = defaultCandidates();
    for (const c of cands) {
      await confirm(c);
      await capture(`SH-${c.id}`, c.id, c.shiftId, c.responses);
    }
    await postKey('S2', 'FINAL', baseKey()).expect(201);
    const res = await postKey('S1', 'FINAL', baseKey()).expect(201);
    const s1Run = res.body.run.id as string;
    for (const c of await t.db.select().from(schema.rescoringChunks)) if (c.runId !== s1Run) await processChunk(t.db, c);
    const boom = async () => {
      throw new Error('disk on fire');
    };
    // Last of 5 attempts fails → STALLED and an alert for ops.
    await expect(runChunkJob(t.db, { data: { runId: s1Run, chunkNo: 0 }, attemptsMade: 4, opts: { attempts: 5 } }, { tick: boom })).rejects.toThrow('disk on fire');
    expect((await t.db.select().from(schema.rescoringRuns).where(eq(schema.rescoringRuns.id, s1Run)))[0].status).toBe('STALLED');
    const alerts = (await getRedis().lrange('ph:alerts', 0, -1)).map((a) => JSON.parse(a));
    expect(alerts.some((a) => a.kind === 'scoring.rescore-stalled' && a.runId === s1Run)).toBe(true);
    const blocked = await request(app).post('/normalisations').set('authorization', controller).expect(409);
    expect(blocked.body.details.checks.find((c: any) => c.id === 'no-stalled').ok).toBe(false);

    // Ops retries the dead letter: the chunk completes and publication is unblocked.
    expect(await processChunk(t.db, { runId: s1Run, chunkNo: 0 })).toBe('done');
    expect((await t.db.select().from(schema.rescoringRuns).where(eq(schema.rescoringRuns.id, s1Run)))[0].status).toBe('DONE');
    await request(app).post('/normalisations').set('authorization', controller).expect(201);
  });
});

describe('scoring: publication gate', () => {
  it('publish refused while a sheet is in review', async () => {
    await setupExam(defaultCandidates(), defaultKeys());
    await confirm({ id: 'S1C99', dob: '1999-09-09', deptPrefs: ['DEP01'] });
    await apply('SheetFlagged', { sheetId: 'SH-S1C99', candidateId: 'S1C99', reason: 'NEEDS_REVIEW' });

    const norm = await request(app).post('/normalisations').set('authorization', controller).expect(409);
    expect(norm.body.details.checks.find((c: any) => c.id === 'no-review')).toMatchObject({ ok: false, detail: '1 in review' });
    const rev = await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'First publication' }).expect(409);
    expect(rev.body.error).toBe('preconditions_failed');
    expect(await t.db.select().from(schema.revisions)).toHaveLength(0);

    // The reviewer keys the sheet in by hand: it becomes ACTIVE and is scored on the final key at once.
    await capture('SH-S1C99', 'S1C99', 'S1', answers(baseKey(), 90, 10), 'MANUAL');
    const [score] = await t.db.select().from(schema.sheetScores).where(eq(schema.sheetScores.sheetId, 'SH-S1C99'));
    expect(score).toMatchObject({ keyVersionId: 'S1-v2', scoredBy: 'CAPTURE' });
    // A late duplicate review flag does not undo the manual capture.
    await apply('SheetFlagged', { sheetId: 'SH-S1C99', candidateId: 'S1C99', reason: 'NEEDS_REVIEW' });
    await request(app).post('/normalisations').set('authorization', controller).expect(201);
    const ok = await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'First publication' }).expect(201);
    expect(ok.body.revision).toMatchObject({ revisionNo: 1, status: 'ARMED', count: 25 });
  });

  it('revision disarmed when a new sheet arrives before the minute', async () => {
    await setupExam(defaultCandidates(), defaultKeys());
    await request(app).post('/normalisations').set('authorization', controller).expect(201);
    await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'First publication' }).expect(201);
    const staged = await t.drainEvents('ResultRevisionStaged');
    expect(staged).toHaveLength(1);
    expect(staged[0].payload).toMatchObject({ revisionNo: 1, normalisationVersion: 1, keyVersions: { S1: 2, S2: 2 }, resultsObjectKey: 'rev-1.jsonl', count: 24 });

    // A sheet nobody had seen arrives 30 s before the minute: scored at once, but the revision is now stale.
    await clock.advance(30_000);
    await confirm({ id: 'S2C50', dob: '2001-01-01', deptPrefs: ['DEP02'] });
    await capture('SH-S2C50', 'S2C50', 'S2', answers(baseKey(), 120, 5));
    const [rev1] = await t.db.select().from(schema.revisions).where(eq(schema.revisions.revisionNo, 1));
    expect(rev1.status).toBe('DISARMED');
    expect(rev1.disarmReason).toMatch(/normalisation was computed from the current final scores/i);
    const disarmed = await t.drainEvents('ResultRevisionDisarmed');
    expect(disarmed.map((e) => e.payload.revisionNo)).toEqual([1]);
    // Past its minute, a disarmed revision stays unpublished and invisible.
    await clock.advance(31_000);
    await tickPublication(t.db);
    expect((await t.db.select().from(schema.revisions))[0].status).toBe('DISARMED');
    await request(app).get('/results/me/explain').set('authorization', cand('S1C01')).expect(404);

    // Recompute and stage again: armed, then published by the scheduler at the minute.
    await request(app).post('/normalisations').set('authorization', controller).expect(201);
    const visibleFrom = soon();
    await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom, reason: 'Includes late sheet' }).expect(201);
    expect(await t.drainEvents('SelectionChanged')).toHaveLength(0); // revision 1 was never seen by departments
    await tickPublication(t.db);
    expect((await t.db.select().from(schema.revisions).where(eq(schema.revisions.revisionNo, 2)))[0].status).toBe('ARMED');
    await clock.advance(60_000);
    await tickPublication(t.db);
    expect((await t.db.select().from(schema.revisions).where(eq(schema.revisions.revisionNo, 2)))[0].status).toBe('PUBLISHED');

    // The scheduler also catches a change that bypassed every handler (here: a row edited by hand).
    await request(app).put('/vacancies').set('authorization', controller).send({ DEP01: 3 }).expect(200);
    await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'More vacancies in DEP01' }).expect(201);
    await t.db.update(schema.sheets).set({ status: 'REVIEW' }).where(eq(schema.sheets.sheetId, 'SH-S1C01'));
    await tickPublication(t.db);
    const [rev3] = await t.db.select().from(schema.revisions).where(eq(schema.revisions.revisionNo, 3));
    expect(rev3).toMatchObject({ status: 'DISARMED' });
    expect(rev3.disarmReason).toMatch(/manual review/);
  });
});

describe('scoring: objections', () => {
  it('objection on a changed question is upheld; unchanged is rejected; duplicate key publish decides once', async () => {
    const key = baseKey();
    for (const id of ['C1', 'C2']) {
      await confirm({ id, dob: '2000-01-01', deptPrefs: ['DEP01'] });
      await capture(`SH-${id}`, id, 'S1', answers(key, 100, 20));
    }
    await request(app).post('/objections').set('authorization', cand('C1')).send({ questionNo: 17, claim: 'C is right' }).expect(409); // no key yet
    await postKey('S1', 'PROVISIONAL', key).expect(201);
    const file = async (id: string, questionNo: number) =>
      (await request(app).post('/objections').set('authorization', cand(id)).send({ questionNo, claim: 'The key is wrong' }).expect(201)).body;
    const c1q17 = await file('C1', 17);
    expect(c1q17.payment).toEqual({ purpose: 'OBJECTION', ref: c1q17.objection.id, amountPaise: 10_000 });
    const c1q20 = await file('C1', 20);
    const c2q42 = await file('C2', 42);
    const c2q50 = await file('C2', 50); // paid only after the final key
    const c2q60 = await file('C2', 60); // never paid
    await request(app).post('/objections').set('authorization', cand('C1')).send({ questionNo: 17, claim: 'again' }).expect(409);

    const paid = (o: any, orderId = `ord-${o.objection.id}`) => fakeEvent('ObjectionFeePaid', { objectionId: o.objection.id, candidateId: o.objection.candidateId, orderId });
    const e17 = paid(c1q17);
    expect(await applyEvent(t.db, handlers.ObjectionFeePaid, e17)).toBe('applied');
    expect(await applyEvent(t.db, handlers.ObjectionFeePaid, e17)).toBe('duplicate'); // redelivery
    await applyEvent(t.db, handlers.ObjectionFeePaid, paid(c1q17, 'second-capture')); // distinct event, same objection
    await applyEvent(t.db, handlers.ObjectionFeePaid, paid(c1q20));
    await applyEvent(t.db, handlers.ObjectionFeePaid, paid(c2q42));
    await t.drainEvents();

    // Final key: Q17 changed, Q42 dropped, Q50 changed; Q20 unchanged.
    const final = withChanges(key, { 17: { correct: ['C'] }, 42: { dropped: true }, 50: { correct: ['A', 'C'] } });
    const fin = await postKey('S1', 'FINAL', final).expect(201);
    expect(fin.body.objectionsDecided).toBe(3);
    const decided = await t.drainEvents('ObjectionsDecided');
    expect(decided).toHaveLength(1);
    const verdict = Object.fromEntries(decided[0].payload.decisions.map((d: any) => [d.objectionId, d.upheld]));
    expect(verdict).toEqual({ [c1q17.objection.id]: true, [c1q20.objection.id]: false, [c2q42.objection.id]: true });

    // The same final key posted again: no new version, no second decision.
    const again = await postKey('S1', 'FINAL', final).expect(200);
    expect(again.body).toMatchObject({ created: false, objectionsDecided: 0, key: { id: 'S1-v2' } });
    // A further final version decides nothing already decided.
    await postKey('S1', 'FINAL', withChanges(final, { 20: { correct: ['D'] } })).expect(201);
    expect(await t.drainEvents('ObjectionsDecided')).toHaveLength(0);

    // Paid after the final key: decided at once against it.
    await applyEvent(t.db, handlers.ObjectionFeePaid, paid(c2q50));
    const late = await t.drainEvents('ObjectionsDecided');
    expect(late.map((e) => e.payload.decisions)).toEqual([[{ objectionId: c2q50.objection.id, candidateId: 'C2', upheld: true }]]);

    await apply('RefundIssued', { objectionId: c1q17.objection.id, candidateId: 'C1', refundId: 'rf1', amountPaise: 10_000 });
    const mine = (await request(app).get('/objections/me').set('authorization', cand('C1')).expect(200)).body.objections;
    expect(mine.map((o: any) => [o.questionNo, o.status, o.refunded])).toEqual([[17, 'UPHELD', true], [20, 'REJECTED', false]]);
    const c2 = (await request(app).get('/objections/me').set('authorization', cand('C2')).expect(200)).body.objections;
    expect(c2.find((o: any) => o.id === c2q60.objection.id).status).toBe('AWAITING_PAYMENT');
    await request(app).post('/objections').set('authorization', cand('C1')).send({ questionNo: 30, claim: 'too late' }).expect(409);
    await request(app).get('/objections?shiftId=S1').set('authorization', cand('C1')).expect(403);
    expect((await request(app).get('/objections?shiftId=S1').set('authorization', expert).expect(200)).body.objections).toHaveLength(5);
    expect((await invariant('scoring.decisions-announced')).ok).toBe(true);
  });
});

describe('scoring: corrections, rebuild, explanations', () => {
  it('correction creates revision n+1 with SelectionChanged for affected departments only', async () => {
    const key = baseKey();
    const s1 = [140, 100, 95, 90, 85, 80, 75, 70, 65, 60];
    const s2 = [120, 110, 105, 100, 95, 90, 85, 80, 75, 70];
    const cands: Cand[] = [
      ...s1.map((right, i) => ({ id: `T${i + 1}`, shiftId: 'S1', responses: answers(key, right, i === 0 ? 0 : 5), dob: `199${i}-05-05`, deptPrefs: i === 0 ? ['DEP01'] : [`DEP0${2 + (i % 3)}`, 'DEP05'] })),
      ...s2.map((right, i) => ({
        id: `U${i + 1}`, shiftId: 'S2', responses: answers(key, right, i === 0 ? 0 : 5), dob: `199${i}-06-06`,
        deptPrefs: i === 0 ? ['DEP01', 'DEP02'] : i === 9 ? ['DEP40'] : [`DEP0${2 + ((i + 1) % 3)}`, 'DEP05'],
      })),
    ];
    const vac = { DEP01: 1, DEP02: 2, DEP03: 2, DEP04: 2, DEP05: 2, DEP40: 1 };
    await setupExam(cands, { S1: { final: key }, S2: { final: key } }, vac);

    // Revision 1 is published with a wrong SD for S1 (S14's mistake, injected through the fault switch).
    await faults.set('scoring', { sdOverride_S1: 200 });
    const wrong = await request(app).post('/normalisations').set('authorization', controller).expect(201);
    expect(wrong.body.normalisation.overrides).toEqual({ S1: 200 });
    await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'First publication' }).expect(201);
    await clock.advance(61_000);
    await tickPublication(t.db);
    expect((await t.db.select().from(schema.revisions))[0].status).toBe('PUBLISHED');
    expect(await t.drainEvents('SelectionChanged')).toHaveLength(0);

    // Correction: clear the fault, recompute, stage revision 2 with a reason.
    await faults.clear('scoring');
    const right = await request(app).post('/normalisations').set('authorization', controller).expect(201);
    expect(right.body.normalisation).toMatchObject({ version: 2, overrides: {} });
    const rev2 = await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'Shift S1 was normalised with the wrong SD' }).expect(201);
    expect(rev2.body.revision).toMatchObject({ revisionNo: 2, normalisationVersion: 2, status: 'ARMED' });

    // Expected changes, computed independently with the domain functions.
    const scores = Object.fromEntries(cands.map((c) => [c.id, scoreSheet(c.responses, key)]));
    const good = computeNormalisation(cands.map((c) => ({ shiftId: c.shiftId, rawQ: scores[c.id].rawQ })));
    const bad: NormalisationParams = { ...good, perShift: { ...good.perShift, S1: { ...good.perShift.S1, sd: 200 } } };
    const prefs = Object.fromEntries(cands.map((c) => [c.id, c.deptPrefs]));
    const selectWith = (p: NormalisationParams) =>
      selectCandidates(rankMerit(cands.map((c) => ({ candidateId: c.id, normalised: normalise(scores[c.id].rawQ, c.shiftId, p), wrong: scores[c.id].wrong, dob: c.dob }))), prefs, vac);
    const before = selectWith(bad);
    const after = selectWith(good);
    const expected = new Map<string, { candidateId: string; from: string | null; to: string | null }[]>();
    for (const id of Object.keys(after).sort()) {
      if (before[id] === after[id]) continue;
      for (const d of new Set([before[id], after[id]].filter(Boolean) as string[])) expected.set(d, [...(expected.get(d) ?? []), { candidateId: id, from: before[id], to: after[id] }]);
    }
    expect(expected.has('DEP01')).toBe(true);
    expect(expected.has('DEP40')).toBe(false);
    const changed = await t.drainEvents('SelectionChanged');
    expect(Object.fromEntries(changed.map((e) => [e.payload.departmentId, e.payload.changes]))).toEqual(Object.fromEntries(expected));
    expect(changed.every((e) => e.payload.revisionNo === 2 && e.aggregateVersion === 2)).toBe(true);

    // The candidate sees both revisions and what changed between them, once revision 2 is live.
    expect((await request(app).get('/results/me/revisions').set('authorization', cand('T1')).expect(200)).body.revisions).toHaveLength(1);
    await clock.advance(61_000);
    const revs = (await request(app).get('/results/me/revisions').set('authorization', cand('T1')).expect(200)).body.revisions;
    expect(revs.map((r: any) => [r.revisionNo, r.result.selection])).toEqual([[1, before.T1], [2, 'DEP01']]);
    expect(revs[1].reason).toBe('Shift S1 was normalised with the wrong SD');
    expect(revs[1].changes.map((c: any) => c.field)).toEqual(expect.arrayContaining(['normalised', 'rank', 'selection', 'normalisationVersion']));
    expect(revs[1].changes.find((c: any) => c.field === 'selection')).toEqual({ field: 'selection', from: null, to: 'DEP01' });
  });

  it('rebuilt merit hash equals published', async () => {
    await setupExam(defaultCandidates(), defaultKeys());
    await request(app).post('/normalisations').set('authorization', controller).expect(201);
    const { body } = await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'First publication' }).expect(201);
    const published = body.revision;
    // The staged file holds one ResultRowV1 per candidate.
    const lines = (await s3.get(buckets.results, published.resultsObjectKey)).toString('utf8').trim().split('\n');
    expect(lines).toHaveLength(published.count);
    expect(lines.map((l) => ResultRowV1.parse(JSON.parse(l)).rank)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));

    const snapshot = await t.db.select().from(schema.results).orderBy(schema.results.rank);
    await request(app).post('/merit/rebuild').set('authorization', controller).send({ revisionNo: 1 }).expect(403);
    const rebuilt = await request(app).post('/merit/rebuild').set('authorization', ops).send({ revisionNo: 1 }).expect(200);
    expect(rebuilt.body).toMatchObject({ revisionNo: 1, matches: true, deleted: 24, count: 24, publishedHash: published.meritHash, recomputedHash: published.meritHash });

    // Damage the stored merit list: the invariant notices; a rebuild from history restores it exactly.
    await t.db.update(schema.results).set({ rank: 999 }).where(eq(schema.results.candidateId, snapshot[0].candidateId));
    expect((await invariant('scoring.merit-hash')).ok).toBe(false);
    const again = await request(app).post('/merit/rebuild').set('authorization', ops).send({ revisionNo: 1 }).expect(200);
    expect(again.body.matches).toBe(true);
    expect(await t.db.select().from(schema.results).orderBy(schema.results.rank)).toEqual(snapshot);
    const inv = await checkInvariants(t.db);
    expect(inv.filter((x) => !x.ok)).toEqual([]);
  });

  it('explain lists the four changed questions', async () => {
    // UI fixture (packages/domain/test/explain.test.ts): 123 correct / 18 wrong / 9 blank under the provisional key.
    const special: Record<number, string> = { 17: 'B', 42: 'B', 88: 'A', 103: 'C', 60: 'A' };
    const marked: Record<number, string> = { 17: 'C', 42: 'A', 88: 'D', 103: 'C', 60: 'C' };
    const blanks = [5, 15, 25, 35, 45, 55, 65, 75, 85];
    const otherWrong = [2, 12, 22, 32, 52, 62, 72, 82, 92, 112, 122, 132, 142, 148];
    const oldKey: AnswerKeyEntry[] = Array.from({ length: Q }, (_, i) => ({ q: i + 1, correct: [special[i + 1] ?? L[(i + 1) % 4]], dropped: false }));
    const responses = oldKey
      .map(({ q, correct }) => (marked[q] ? marked[q] : blanks.includes(q) ? '-' : otherWrong.includes(q) ? L[(L.indexOf(correct[0]) + 1) % 4] : correct[0]))
      .join('');
    const newKey = withChanges(oldKey, { 17: { correct: ['C'] }, 42: { dropped: true }, 88: { correct: ['A', 'D'] }, 103: { correct: ['B'] }, 5: { correct: ['C'] }, 60: { correct: ['B'] }, 130: { correct: ['C', 'A'] } });
    const cands: Cand[] = [
      { id: 'CX', shiftId: 'S1', responses, dob: '1998-04-12', deptPrefs: ['DEP01'] },
      ...[100, 90, 80, 70, 60].map((r, i) => ({ id: `CO${i}`, shiftId: 'S1', responses: answers(oldKey, r, 10), dob: '1999-01-01', deptPrefs: ['DEP02'] })),
    ];
    await setupExam(cands, { S1: { provisional: oldKey, final: newKey } });
    await request(app).post('/normalisations').set('authorization', controller).expect(201);
    await request(app).post('/revisions').set('authorization', controller).send({ visibleFrom: soon(), reason: 'First publication' }).expect(201);

    // Not before the minute.
    const early = await request(app).get('/results/me/explain').set('authorization', cand('CX')).expect(404);
    expect(early.body.error).toBe('not_yet_published');
    await clock.advance(61_000);

    const { body } = await request(app).get('/results/me/explain').set('authorization', cand('CX')).expect(200);
    expect(body.changes).toEqual([
      { q: 17, change: 'Answer changed from B to C', marked: 'C', beforeQ: -1, afterQ: 4, deltaQ: 5 },
      { q: 42, change: 'Question dropped: everyone gets the mark', marked: 'A', beforeQ: -1, afterQ: 4, deltaQ: 5 },
      { q: 88, change: 'A or D now both accepted', marked: 'D', beforeQ: -1, afterQ: 4, deltaQ: 5 },
      { q: 103, change: 'Answer changed from C to B', marked: 'C', beforeQ: 4, afterQ: -1, deltaQ: -5 },
    ]);
    expect(body.raw).toMatchObject({ before: { marks: 118.5, correct: 123, wrong: 18, blank: 9 }, after: { marks: 121, correct: 124, wrong: 16, blank: 9, dropped: 1 }, deltaQ: 10 });
    expect(body.trace).toEqual({
      sheetId: 'SH-CX', imageKey: 'sheets/SH-CX.svg', imageSha256: 'sha-SH-CX',
      provisionalKey: { id: 'S1-v1', version: 1 }, finalKey: { id: 'S1-v2', version: 2 }, normalisationVersion: 1,
    });
    expect(body.normalisation).toMatchObject({ version: 1, shiftId: 'S1', sdOverride: null });
    expect(body.normalisation.shift.n).toBe(6);

    // Helpdesk can look it up (audited); another candidate cannot.
    await request(app).get('/results/CX/explain').set('authorization', cand('CO1')).expect(403);
    const desk = await request(app).get('/results/CX/explain').set('authorization', helpdesk).expect(200);
    expect(desk.body.changes).toHaveLength(4);
    expect(await t.db.select().from(schema.helpdeskLookups)).toHaveLength(1);
  });
});
