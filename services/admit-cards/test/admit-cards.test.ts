import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import type { Express } from 'express';
import QRCode from 'qrcode';
import { and, eq } from 'drizzle-orm';
import { buckets, queues, reportingTimeFor } from '@ph/contracts';
import { adaptPayload, applyEvent, closeQueues, closeRedis, createApp, createLogger, finishApp, queue, s3, signToken } from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi } from '../src/api';
import { handlers } from '../src/handlers';
import { generateCard, pdfKeyFor, processUrgent, urgentJobId } from '../src/core';
import { chunkJobId, createRun, processChunk, runSummary, sweep, type ChunkJob } from '../src/runs';
import { checkInvariants } from '../src/invariants';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let app: Express;
let pngPhoto: Buffer;

// Object storage is not emptied between runs: candidate ids are unique per test run.
const RUN = Date.now().toString(36).toUpperCase();
const cid = (n: string | number) => `T${RUN}${n}`;
const SVG_KEY = 'test/placeholder.svg';
const PNG_KEY = 'test/photo-v2.png';

const tokenFor = (candidateId: string) => `Bearer ${signToken({ sub: `u-${candidateId}`, role: 'candidate', candidateId })}`;
const staff = (role: 'controller' | 'helpdesk' | 'ops') => `Bearer ${signToken({ sub: `staff-${role}`, role })}`;

async function confirm(candidateId: string, name = 'Kavya Menon') {
  await applyEvent(t.db, handlers.ApplicationConfirmed, fakeEvent('ApplicationConfirmed', {
    candidateId, name, dob: '1998-04-12', phone: '9800000421', hasWhatsapp: true, submittedAt: '2026-10-02T05:00:00.000Z',
    districtPrefs: ['DT17', 'DT05', 'DT01'], deptPrefs: ['DEP01'], needsGroundFloor: false, needsScribe: false,
    photoKey: SVG_KEY, photoVersion: 1, feeMode: 'PAID',
  }));
}

function seatEvent(candidateId: string, over: Partial<Record<string, unknown>> = {}) {
  const payload = {
    candidateId, centreId: 'CEN-DT05-01', centreName: 'Government High School, Bhadragiri', district: 'DT05', shiftId: 'S1',
    seatNo: 17, room: 'R-03', groundFloor: false, scribe: false, assignmentVersion: 1, runId: 'alloc-1', reason: 'ALLOCATION', ...over,
  };
  return fakeEvent('SeatAssigned', payload, { producer: 'exam-ops', aggregateVersion: payload.assignmentVersion as number });
}
const seat = (candidateId: string, over: Partial<Record<string, unknown>> = {}) => applyEvent(t.db, handlers.SeatAssigned, seatEvent(candidateId, over));

async function seated(candidateId: string, over: Partial<Record<string, unknown>> = {}) {
  await confirm(candidateId);
  await seat(candidateId, over);
}

const cardsOf = (candidateId: string) =>
  t.db.select().from(schema.cards).where(eq(schema.cards.candidateId, candidateId)).orderBy(schema.cards.version);
const allCards = () => t.db.select().from(schema.cards);
const liveJobs = (name: string) => queue(name).getJobs(['waiting', 'delayed', 'active', 'prioritized', 'paused']);

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'admit-cards', schema, redisDb: 5,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  await s3.ensureBuckets();
  await s3.put(buckets.photos, SVG_KEY, '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="150"/>', 'image/svg+xml');
  pngPhoto = await QRCode.toBuffer('a stand-in photograph', { type: 'png', width: 240 });
  await s3.put(buckets.photos, PNG_KEY, pngPhoto, 'image/png');
  const logger = createLogger('admit-cards-test');
  app = createApp('admit-cards', logger);
  app.use(buildApi(t.db));
  finishApp(app, logger);
});
beforeEach(async () => {
  delete process.env.ADMIT_CARD_EVENT_VERSION;
  await t.reset();
});
afterAll(async () => {
  await closeQueues();
  await t.pool.end();
  await closeRedis();
});

describe('admit-cards', () => {
  it('killed worker mid-run → all cards, no duplicates', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => cid(`K${String(i).padStart(2, '0')}`));
    for (const id of ids) await seated(id, { seatNo: ids.indexOf(id) + 1 });
    await t.drainEvents();

    const res = await request(app).post('/runs').set('authorization', staff('controller')).send({ chunkSize: 10 });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'RUNNING', total: 25, chunks: 3 });
    const runId = res.body.id as string;
    const jobs = await liveJobs(queues.admitCardBulk);
    expect(jobs.map((j) => j.id).sort()).toEqual([0, 1, 2].map((n) => chunkJobId(runId, n)));
    const chunk = (n: number) => jobs.find((j) => j.id === chunkJobId(runId, n))!.data as ChunkJob;

    // The worker dies after its 4th card in chunk 0 (as faults.tick would exit the process).
    const started = performance.now();
    await expect(
      processChunk(t.db, chunk(0), { afterCandidate: (i) => { if (i === 3) throw new Error('killed'); } }),
    ).rejects.toThrow('killed');
    expect(await allCards()).toHaveLength(4);

    // BullMQ redelivers chunk 0; the 4 done candidates are skipped. Other chunks run normally.
    const again = await processChunk(t.db, chunk(0));
    expect(again).toMatchObject({ generated: 6, skipped: 4 });
    await processChunk(t.db, chunk(1));
    const last = await processChunk(t.db, chunk(2));
    const perCard = (performance.now() - started) / 25;
    console.info(`[admit-cards] bulk: ${perCard.toFixed(1)} ms per card (render + S3 put + commit)`);
    expect(last).toMatchObject({ total: 25, done: 25, status: 'COMPLETED' });

    // A late duplicate delivery of an already finished chunk changes nothing.
    await processChunk(t.db, chunk(1));
    const cards = await allCards();
    expect(cards).toHaveLength(25);
    expect(new Set(cards.map((c) => c.candidateId)).size).toBe(25);
    expect(cards.every((c) => c.version === 1 && c.status === 'ISSUED' && c.runId === runId)).toBe(true);

    const summary = (await request(app).get(`/runs/${runId}`).set('authorization', staff('ops'))).body;
    expect(summary).toMatchObject({ status: 'COMPLETED', gaps: 0, duplicates: 0, counts: { total: 25, done: 25, pending: 0, cardsPrinted: 25 } });
    const events = await t.drainEvents();
    expect(events.filter((e) => e.type === 'AdmitCardIssued')).toHaveLength(25);
    const progress = events.filter((e) => e.type === 'AdmitCardRunProgress');
    expect(progress.at(-1)!.payload).toEqual({ runId, total: 25, done: 25 });
    expect(progress.map((e) => e.aggregateVersion)).toEqual([...progress.map((e) => e.aggregateVersion)].sort((a, b) => a - b));
    const inv = await checkInvariants(t.db);
    expect(inv.filter((i) => !i.ok)).toEqual([]);
  });

  it('rerun after partial write creates no duplicate card', async () => {
    const id = cid('P1');
    await seated(id);
    const res = await request(app).post('/runs').set('authorization', staff('ops')).send({});
    const runId = res.body.id as string;
    const job = (await liveJobs(queues.admitCardBulk))[0].data as ChunkJob;

    // Killed after the PDF reached object storage, before the card row committed.
    await expect(
      processChunk(t.db, job, { generate: { afterPdfPut: () => { throw new Error('killed after put'); } } }),
    ).rejects.toThrow('killed after put');
    expect(await s3.exists(buckets.admitCards, pdfKeyFor(id, 1))).toBe(true);
    expect(await cardsOf(id)).toHaveLength(0);
    const [task] = await t.db.select().from(schema.tasks).where(and(eq(schema.tasks.runId, runId), eq(schema.tasks.candidateId, id)));
    expect(task.status).toBe('PENDING');

    // The rerun computes the same version and overwrites the same key.
    await processChunk(t.db, job);
    const cards = await cardsOf(id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ version: 1, pdfKey: pdfKeyFor(id, 1), status: 'ISSUED' });
    expect(await s3.exists(buckets.admitCards, pdfKeyFor(id, 2))).toBe(false);
    const pdf = await s3.get(buckets.admitCards, pdfKeyFor(id, 1));
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');

    // And once more after success: nothing printed, nothing announced.
    expect((await generateCard(t.db, id)).outcome).toBe('UNCHANGED');
    expect(await cardsOf(id)).toHaveLength(1);
    expect(await t.drainEvents('AdmitCardIssued')).toHaveLength(1);
  });

  it('photo update regenerates only that card via urgent queue', async () => {
    const [a, b, c] = [cid('PA'), cid('PB'), cid('PC')];
    for (const id of [a, b, c]) {
      await seated(id);
      expect((await generateCard(t.db, id)).outcome).toBe('ISSUED');
    }
    await t.drainEvents();

    const photo = fakeEvent('PhotoUpdated', { candidateId: b, photoKey: PNG_KEY, photoVersion: 2 }, { aggregateVersion: 2 });
    await applyEvent(t.db, handlers.PhotoUpdated, photo);
    await applyEvent(t.db, handlers.PhotoUpdated, photo); // redelivery
    // A different event carrying the same (now old) photo version.
    await applyEvent(t.db, handlers.PhotoUpdated, fakeEvent('PhotoUpdated', { candidateId: b, photoKey: PNG_KEY, photoVersion: 2 }));

    const [v1] = await cardsOf(b);
    expect(v1).toMatchObject({ status: 'REVOKED', revokeReason: 'PHOTO_UPDATED' });
    const revoked = await t.drainEvents('AdmitCardRevoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0].payload).toMatchObject({ candidateId: b, version: 1, reason: 'PHOTO_UPDATED' });

    const urgent = await liveJobs(queues.admitCardUrgent);
    expect(urgent).toHaveLength(1);
    expect(urgent[0].id).toBe(urgentJobId(b, 2, 1));
    expect(await liveJobs(queues.admitCardBulk)).toHaveLength(0);

    expect(await processUrgent(t.db, urgent[0].data)).toMatchObject({ outcome: 'ISSUED', version: 2 });
    const bCards = await cardsOf(b);
    expect(bCards.map((k) => [k.version, k.status, k.photoVersion])).toEqual([[1, 'REVOKED', 1], [2, 'ISSUED', 2]]);
    for (const other of [a, c]) {
      expect((await cardsOf(other)).map((k) => [k.version, k.status])).toEqual([[1, 'ISSUED']]);
    }
    const issued = await t.drainEvents('AdmitCardIssued');
    expect(issued.map((e) => e.payload.candidateId)).toEqual([b]);
  });

  it('a candidate seated after cards were released gets one through the urgent queue', async () => {
    const early = cid('LE');
    await seated(early);
    const run = await createRun(t.db, { requestedBy: 'test' });
    expect(run.total).toBeGreaterThanOrEqual(1);
    const late = cid('LL');
    await confirm(late);
    await seat(late); // its seat event arrives after the run took its snapshot
    const urgent = (await liveJobs(queues.admitCardUrgent)).filter((j) => String(j.id).includes(late));
    expect(urgent).toHaveLength(1);
    expect(await processUrgent(t.db, urgent[0].data)).toMatchObject({ outcome: 'ISSUED', version: 1 });
    expect((await cardsOf(late)).map((k) => [k.version, k.status])).toEqual([[1, 'ISSUED']]);
  });

  it('stale SeatAssigned is ignored', async () => {
    const id = cid('S1');
    await confirm(id);
    await seat(id, { assignmentVersion: 2, centreId: 'CEN-DT09-02', centreName: 'Model School, Indravati', district: 'DT08' });
    await seat(id, { assignmentVersion: 1, centreId: 'CEN-DT05-01' }); // older, arrives late
    const [proj] = await t.db.select().from(schema.candidates).where(eq(schema.candidates.candidateId, id));
    expect(proj).toMatchObject({ seatVersion: 2, centreId: 'CEN-DT09-02' });

    expect((await generateCard(t.db, id)).card).toMatchObject({ centreId: 'CEN-DT09-02', seatVersion: 2 });
    await t.drainEvents();
    await seat(id, { assignmentVersion: 1, centreId: 'CEN-DT05-01' });
    await seat(id, { assignmentVersion: 2, centreId: 'CEN-DT05-01' }); // same version again: not newer
    expect((await cardsOf(id)).map((k) => k.status)).toEqual(['ISSUED']);
    expect(await liveJobs(queues.admitCardUrgent)).toHaveLength(0);
    expect(await t.drainEvents()).toHaveLength(0);
  });

  it('centre change revokes v1 and issues v2 with the new centre', async () => {
    const id = cid('C1');
    await seated(id, { centreId: 'CEN-DT05-01' });
    await generateCard(t.db, id);
    await t.drainEvents();

    await seat(id, { assignmentVersion: 2, centreId: 'CEN-DT05-04', centreName: 'Polytechnic College, Bhadragiri', room: 'R-11', seatNo: 4, reason: 'CENTRE_CANCELLED' });
    expect((await cardsOf(id))[0]).toMatchObject({ version: 1, status: 'REVOKED', revokeReason: 'CENTRE_CHANGED' });
    const mid = await request(app).get('/cards/me').set('authorization', tokenFor(id));
    expect(mid.body).toMatchObject({ status: 'QUEUED', replacing: { version: 1, reason: 'CENTRE_CHANGED' } });
    expect(mid.body.downloadUrl).toBeUndefined();

    const urgent = await liveJobs(queues.admitCardUrgent);
    expect(urgent.map((j) => j.id)).toEqual([urgentJobId(id, 1, 2)]);
    await processUrgent(t.db, urgent[0].data);

    const [v1, v2] = await cardsOf(id);
    expect(v1.centreId).toBe('CEN-DT05-01');
    expect(v2).toMatchObject({ version: 2, status: 'ISSUED', centreId: 'CEN-DT05-04', room: 'R-11', seatNo: 4, seatVersion: 2 });
    const events = await t.drainEvents();
    expect(events.map((e) => e.type)).toEqual(['AdmitCardRevoked', 'AdmitCardIssued']);
    expect(events[1].payload).toMatchObject({ version: 2, centreId: 'CEN-DT05-04', pdfKey: pdfKeyFor(id, 2) });

    const me = await request(app).get('/cards/me').set('authorization', tokenFor(id));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ status: 'ISSUED', version: 2, centre: { centreId: 'CEN-DT05-04' } });
    expect(me.body.downloadUrl).toContain(encodeURIComponent(pdfKeyFor(id, 2)).replace(/%2F/g, '/'));
    expect(me.body.history.map((h: any) => [h.version, h.status])).toEqual([[2, 'ISSUED'], [1, 'REVOKED']]);
    expect(JSON.stringify(me.body.history)).not.toContain('http');
  });

  it('other candidate is forbidden', async () => {
    const [a, b] = [cid('F1'), cid('F2')];
    for (const id of [a, b]) {
      await seated(id);
      await generateCard(t.db, id);
    }
    await request(app).get(`/cards/${b}`).set('authorization', tokenFor(a)).expect(403);
    const own = await request(app).get(`/cards/${a}`).set('authorization', tokenFor(a)).expect(200);
    expect(own.body.downloadUrl).toBeUndefined();
    const helpdesk = await request(app).get(`/cards/${b}`).set('authorization', staff('helpdesk')).expect(200);
    expect(helpdesk.body).toMatchObject({ status: 'ISSUED', version: 1 });
    expect(helpdesk.body.downloadUrl).toBeUndefined();
    await request(app).get('/cards/me').set('authorization', staff('helpdesk')).expect(403);
    await request(app).post('/runs').set('authorization', tokenFor(a)).send({}).expect(403);
    const me = await request(app).get('/cards/me').set('authorization', tokenFor(a)).expect(200);
    expect(me.body.downloadUrl).toContain(pdfKeyFor(a, 1).split('/')[0]);
  });

  it('AdmitCardIssued v2 carries reportingTime; ADMIT_CARD_EVENT_VERSION=1 emits v1', async () => {
    const [a, b] = [cid('V1'), cid('V2')];
    await seated(a, { shiftId: 'S1' });
    await seated(b, { shiftId: 'S3' });
    await generateCard(t.db, a);
    process.env.ADMIT_CARD_EVENT_VERSION = '1';
    await generateCard(t.db, b);
    const [ea, eb] = await t.drainEvents('AdmitCardIssued');
    expect(ea.version).toBe(2);
    expect(ea.payload).toMatchObject({ candidateId: a, reportingTime: reportingTimeFor('S1'), maskedName: 'K•••• M••••' });
    expect(eb.version).toBe(1);
    expect(eb.payload.reportingTime).toBeUndefined();
    expect(eb.payload.candidateId).toBe(b);
    // A v2 consumer reading the old producer's event gets the same field, derived from the shift.
    expect((adaptPayload('AdmitCardIssued', 1, 2, eb.payload) as any).reportingTime).toBe(reportingTimeFor('S3'));
  });

  it('card status is QUEUED with run progress while the run is pending', async () => {
    const ids = [cid('Q1'), cid('Q2'), cid('Q3')];
    for (const id of ids) await seated(id);
    await confirm(cid('Q4')); // no seat: not part of the run
    const res = await request(app).post('/runs').set('authorization', staff('controller')).send({ chunkSize: 2 });
    expect(res.body.total).toBe(3);
    await request(app).post('/runs').set('authorization', staff('controller')).send({}).expect(409);

    const q3 = await request(app).get('/cards/me').set('authorization', tokenFor(ids[2])).expect(200);
    expect(q3.body).toMatchObject({ status: 'QUEUED', run: { runId: res.body.id, total: 3, done: 0 }, position: 3 });
    const q4 = await request(app).get('/cards/me').set('authorization', tokenFor(cid('Q4'))).expect(200);
    expect(q4.body).toMatchObject({ status: 'NOT_AVAILABLE', reason: 'NO_SEAT' });

    const jobs = await liveJobs(queues.admitCardBulk);
    await processChunk(t.db, jobs.find((j) => j.id === chunkJobId(res.body.id, 0))!.data);
    const later = await request(app).get('/cards/me').set('authorization', tokenFor(ids[2])).expect(200);
    expect(later.body).toMatchObject({ status: 'QUEUED', run: { done: 2 }, position: 1 });
  });

  it('sweeper re-enqueues lost chunk jobs once and finishes the run', async () => {
    for (const id of [cid('W1'), cid('W2'), cid('W3')]) await seated(id);
    const res = await request(app).post('/runs').set('authorization', staff('ops')).send({ chunkSize: 2 });
    const runId = res.body.id as string;
    await queue(queues.admitCardBulk).obliterate({ force: true }); // Redis lost the jobs
    expect(await sweep(t.db)).toMatchObject({ chunksAdded: 2 });
    expect(await sweep(t.db)).toMatchObject({ chunksAdded: 0 });
    const jobs = await liveJobs(queues.admitCardBulk);
    expect(jobs).toHaveLength(2);
    for (const j of jobs) await processChunk(t.db, j.data);
    expect(await runSummary(t.db, runId)).toMatchObject({ status: 'COMPLETED', gaps: 0, duplicates: 0 });
    // A revoked card whose reissue job vanished is picked up too.
    await seat(cid('W1'), { assignmentVersion: 2, centreId: 'CEN-DT05-09' });
    await queue(queues.admitCardUrgent).obliterate({ force: true });
    expect(await sweep(t.db)).toMatchObject({ reissuesAdded: 1 });
    expect((await liveJobs(queues.admitCardUrgent)).map((j) => j.id)).toEqual([urgentJobId(cid('W1'), 1, 2)]);
  });
});
