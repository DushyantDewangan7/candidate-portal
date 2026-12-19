// Retries of a corrupt file back off 50 ms, 100 ms in tests instead of 1 s, 2 s.
process.env.SCAN_RETRY_DELAY_MS = '50';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import fc from 'fast-check';
import type { Express } from 'express';
import { eq } from 'drizzle-orm';
import { buckets, queues } from '@ph/contracts';
import {
  applyEvent, clock, closeQueues, closeRedis, createApp, createLogger, finishApp, getRedis, queue, s3, sha256, signToken, sleep,
} from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi } from '../src/api';
import { handlers } from '../src/handlers';
import { CorruptSheetError, processScanJob } from '../src/core';
import { checkInvariants } from '../src/invariants';
import { scanJobId, sweepUploaded } from '../src/queue';
import { startScanWorker } from '../src/scan-worker';
import { corruptSheetBytes, parseSheetSvg, renderSheetSvg, type SheetData } from '../../../simulators/hub/src/sheet';
import { resumeBatch, runBatch, type HubConfig } from '../../../simulators/hub/src/hub';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let app: Express;
let server: Server;
let baseUrl: string;

const bearer = (token: string) => `Bearer ${token}`;
const hubToken = (hubId = 'H01') => signToken({ sub: `staff-hub-${hubId}`, role: 'hub', hubId });
const controller = bearer(signToken({ sub: 'staff-controller', role: 'controller' }));
const candidate = (candidateId: string) => bearer(signToken({ sub: `u-${candidateId}`, role: 'candidate', candidateId }));
const hub = bearer(hubToken('H01'));

/** Deterministic 150-char answers with all six kinds of mark. */
const answers = (n: number) => Array.from({ length: 150 }, (_, q) => 'ABCD-*'[(q * 7 + n * 13) % 6]).join('');
const spec = (serial: string, candidateId: string, over: Partial<SheetData> = {}): SheetData => ({
  serial, candidateId, shiftId: 'S1', responses: answers(serial.length + candidateId.charCodeAt(candidateId.length - 1)), readable: true, ...over,
});
const svg = (s: SheetData) => Buffer.from(renderSheetSvg(s));

function register(batchId: string, items: { serial: string; body: Buffer }[], auth = hub) {
  return request(app).post('/batches').set('authorization', auth).send({ batchId, sheets: items.map((i) => ({ serial: i.serial, sha256: sha256(i.body) })) });
}
function put(batchId: string, serial: string, body: Buffer, auth = hub) {
  return request(app).put(`/batches/${batchId}/sheets/${serial}`).set('authorization', auth).set('content-type', 'image/svg+xml').send(body);
}
async function sheetRow(serial: string) {
  const [s] = await t.db.select().from(schema.sheets).where(eq(schema.sheets.serial, serial));
  return s;
}
/** Runs every queued scan job once, as the worker would (and proves each stored sheet was enqueued). */
async function runQueuedJobs() {
  const jobs = await queue(queues.scanRead).getJobs(['waiting', 'delayed', 'prioritized']);
  for (const j of jobs) await processScanJob(t.db, j.data, { attempt: 1, finalAttempt: false }).catch(() => undefined);
  return jobs.length;
}
async function expectInvariantsOk() {
  const results = await checkInvariants(t.db);
  expect(results.filter((r) => !r.ok)).toEqual([]);
}
async function waitFor(check: () => Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error('condition not reached in time');
}
const attendanceEvent = (centreSeq: number, records: { candidateId: string; present: boolean }[], centreId = 'CEN01', shiftId = 'S1') =>
  fakeEvent('AttendanceRecorded', { centreId, shiftId, centreSeq, records }, { producer: 'exam-ops', aggregateId: `attendance:${centreId}:${shiftId}`, aggregateVersion: centreSeq });

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'scanning', schema, redisDb: 6,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  await s3.ensureBuckets([buckets.sheets]);
  const logger = createLogger('scanning-test');
  app = createApp('scanning', logger);
  app.use(buildApi(t.db));
  finishApp(app, logger);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => t.reset());
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await closeQueues();
  await t.pool.end();
  await closeRedis();
});

describe('sheet format (simulated OMR)', () => {
  it('renders a sheet that parses back to the same marks, and rejects anything else', () => {
    const s = spec('FMT-1', 'C0000001');
    const parsed = parseSheetSvg(svg(s));
    expect(parsed).toEqual({ ok: true, sheet: s });
    expect(parseSheetSvg(corruptSheetBytes('FMT-1')).ok).toBe(false);
    expect(parseSheetSvg('<svg xmlns="http://www.w3.org/2000/svg"></svg>').ok).toBe(false);
    expect(parseSheetSvg(renderSheetSvg({ ...s, responses: 'ABC' })).ok).toBe(false);
    // Unreadable: marks are not trusted, so short or missing responses still parse.
    expect(parseSheetSvg(renderSheetSvg({ ...s, readable: false, responses: '' }))).toMatchObject({ ok: true, sheet: { readable: false } });
  });
});

describe('scanning', () => {
  it('broken upload resumes with only missing sheets', async () => {
    const sheets = Array.from({ length: 10 }, (_, i) => spec(`BRK-${i}`, `C00001${i}`));
    const cfg: HubConfig = { scanningUrl: baseUrl, token: hubToken('H01'), concurrency: 3 };
    const run = await runBatch(cfg, { batchId: 'B-BRK', sheets, breakAtPct: 40 });
    expect(run.passes[0]).toEqual({ attempted: 4, broken: true, statuses: { 201: 4 } });
    expect(run.missingAfter).toBe(6);

    const missing = await request(app).get('/batches/B-BRK/missing').set('authorization', hub);
    expect(missing.status).toBe(200);
    expect(missing.body.missing).toEqual(sheets.slice(4).map((s) => s.serial));

    const resumed = await resumeBatch(cfg, 'B-BRK');
    expect(resumed).toMatchObject({ asked: 6, pass: { attempted: 6, broken: false, statuses: { 201: 6 } }, missingAfter: 0 });

    const status = await request(app).get('/batches/B-BRK').set('authorization', hub);
    expect(status.body).toMatchObject({ expected: 10, stored: 10, missing: 0, conflicts: 0, byStatus: { UPLOADED: 10 } });
    expect(await t.db.$count(schema.sheets)).toBe(10);
    expect(await runQueuedJobs()).toBe(10);
    expect(await t.drainEvents('SheetCaptured')).toHaveLength(10);
    await expectInvariantsOk();
  });

  it('same batch twice stores each sheet once', async () => {
    const sheets = Array.from({ length: 5 }, (_, i) => spec(`TWC-${i}`, `C00002${i}`));
    const cfg: HubConfig = { scanningUrl: baseUrl, token: hubToken('H01') };
    const run = await runBatch(cfg, { batchId: 'B-TWICE', sheets, uploadTwice: true });
    expect(run.manifest).toBe(201);
    expect(run.passes.map((p) => p.statuses)).toEqual([{ 201: 5 }, { 200: 5 }]);
    expect(await t.db.$count(schema.sheets)).toBe(5);
    // One scan job per image, however many times it was uploaded.
    expect(await runQueuedJobs()).toBe(5);
    await runQueuedJobs(); // and each job processed twice
    const captured = await t.drainEvents('SheetCaptured');
    expect(new Set(captured.map((e) => e.payload.sheetId)).size).toBe(5);
    expect(captured).toHaveLength(5);

    // The same batch id with a different manifest is refused.
    const other = await register('B-TWICE', [{ serial: 'TWC-0', body: Buffer.from('different') }]);
    expect(other.status).toBe(409);
    await expectInvariantsOk();
  });

  it('same serial with a different image is flagged as a conflict, not overwritten', async () => {
    const first = svg(spec('CNF-1', 'C0000100'));
    const second = svg(spec('CNF-1', 'C0000100', { responses: answers(99) }));
    await register('B-CNF1', [{ serial: 'CNF-1', body: first }]).expect(201);
    await put('B-CNF1', 'CNF-1', first).expect(201);
    await runQueuedJobs();
    expect((await sheetRow('CNF-1')).status).toBe('CAPTURED');
    await t.drainEvents();

    await register('B-CNF2', [{ serial: 'CNF-1', body: second }]).expect(201);
    const res = await put('B-CNF2', 'CNF-1', second);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('sheet_conflict');

    const row = await sheetRow('CNF-1');
    expect(row).toMatchObject({ sha256: sha256(first), status: 'REVIEW', flagReason: 'CONFLICT' });
    expect((await s3.get(buckets.sheets, row.imageKey)).equals(first)).toBe(true);
    expect(await t.db.$count(schema.sheetConflicts)).toBe(1);
    const flags = await t.drainEvents('SheetFlagged');
    expect(flags.map((e) => e.payload)).toEqual([{ sheetId: row.sheetId, candidateId: 'C0000100', reason: 'CONFLICT' }]);

    // The same conflicting image again: still 409, recorded once, announced once.
    const again = await put('B-CNF2', 'CNF-1', second);
    expect(again.status).toBe(409);
    expect(again.body.details.alreadyRecorded).toBe(true);
    expect(await t.drainEvents()).toHaveLength(0);
    // The second batch is not stuck resuming a sheet that was recorded as a conflict.
    expect((await request(app).get('/batches/B-CNF2/missing').set('authorization', hub)).body.missing).toEqual([]);

    const review = await request(app).get('/review').set('authorization', controller);
    expect(review.body.tasks).toHaveLength(1);
    expect(review.body.tasks[0]).toMatchObject({ kind: 'CONFLICT', serial: 'CNF-1' });
    expect(review.body.tasks[0].conflictingImages).toHaveLength(1);
    await expectInvariantsOk();
  });

  it('corrupt image quarantined and next sheet processed', async () => {
    const bad = corruptSheetBytes('COR-1');
    const good = svg(spec('COR-2', 'C0000201'));
    await register('B-COR', [{ serial: 'COR-1', body: bad }, { serial: 'COR-2', body: good }]).expect(201);
    await put('B-COR', 'COR-1', bad).expect(201);
    await put('B-COR', 'COR-2', good).expect(201);

    // Not the final attempt: throws so BullMQ retries, and nothing changes.
    await expect(processScanJob(t.db, { serial: 'COR-1', sha256: sha256(bad) }, { attempt: 1, finalAttempt: false })).rejects.toBeInstanceOf(CorruptSheetError);
    expect((await sheetRow('COR-1')).status).toBe('UPLOADED');

    // A real worker with one slot: the bad file backs off between attempts, the good one goes through.
    const worker = startScanWorker(t.db, { concurrency: 1 });
    try {
      await waitFor(async () => (await sheetRow('COR-1')).status === 'QUARANTINED' && (await sheetRow('COR-2')).status === 'CAPTURED');
    } finally {
      await worker.close();
    }
    const badJob = await queue(queues.scanRead).getJob(scanJobId('COR-1', sha256(bad)));
    const goodJob = await queue(queues.scanRead).getJob(scanJobId('COR-2', sha256(good)));
    expect(await badJob!.getState()).toBe('failed');
    expect(badJob!.attemptsMade).toBe(3);
    expect(goodJob!.finishedOn!).toBeLessThan(badJob!.finishedOn!);

    const [q] = await t.db.select().from(schema.quarantine);
    expect(q).toMatchObject({ serial: 'COR-1', attempts: 3 });
    expect((await t.drainEvents('SheetFlagged')).map((e) => e.payload.reason)).toEqual(['CORRUPT']);
    const alerts = (await getRedis().lrange('ph:alerts', 0, -1)).map((a) => JSON.parse(a));
    expect(alerts).toEqual([expect.objectContaining({ kind: 'corrupt-sheet', serial: 'COR-1' })]);
    await expectInvariantsOk();
  });

  it('unreadable sheet goes to review and manual answers capture it', async () => {
    const s = spec('UNR-1', 'C0000300', { readable: false });
    const body = svg(s);
    await register('B-UNR', [{ serial: 'UNR-1', body }]).expect(201);
    await put('B-UNR', 'UNR-1', body).expect(201);
    await runQueuedJobs();
    const row = await sheetRow('UNR-1');
    expect(row).toMatchObject({ status: 'REVIEW', flagReason: 'NEEDS_REVIEW', candidateId: 'C0000300' });
    expect((await t.drainEvents()).map((e) => [e.type, e.payload.reason])).toEqual([['SheetFlagged', 'NEEDS_REVIEW']]);

    await request(app).get('/review').set('authorization', candidate('C0000300')).expect(403);
    const review = await request(app).get('/review?limit=5').set('authorization', controller);
    expect(review.body.tasks).toEqual([expect.objectContaining({ kind: 'UNREADABLE', sheetId: row.sheetId, serial: 'UNR-1' })]);
    expect(review.body.tasks[0].imageUrl).toContain('UNR-1');

    await request(app).post(`/review/${row.sheetId}`).set('authorization', controller).send({ responses: 'ABC' }).expect(400);
    const done = await request(app).post(`/review/${row.sheetId}`).set('authorization', controller).send({ responses: s.responses });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'CAPTURED', source: 'MANUAL' });
    const captured = await t.drainEvents('SheetCaptured');
    expect(captured.map((e) => e.payload)).toEqual([expect.objectContaining({ sheetId: row.sheetId, source: 'MANUAL', responses: s.responses, candidateId: 'C0000300' })]);

    await request(app).post(`/review/${row.sheetId}`).set('authorization', controller).send({ responses: s.responses }).expect(409);
    expect((await request(app).get('/review/stats').set('authorization', controller)).body).toMatchObject({ open: 0, done: 1 });
    await expectInvariantsOk();
  });

  it("absent candidate's sheet flagged not captured (attendance before the sheet)", async () => {
    await applyEvent(t.db, handlers.AttendanceRecorded, attendanceEvent(2, [{ candidateId: 'C0000400', present: false }, { candidateId: 'C0000401', present: true }]));
    // An older snapshot from the same centre arriving late says present: ignored.
    await applyEvent(t.db, handlers.AttendanceRecorded, attendanceEvent(1, [{ candidateId: 'C0000400', present: true }]));

    const absent = svg(spec('ABS-0', 'C0000400'));
    const present = svg(spec('ABS-1', 'C0000401'));
    await register('B-ABS', [{ serial: 'ABS-0', body: absent }, { serial: 'ABS-1', body: present }]).expect(201);
    await put('B-ABS', 'ABS-0', absent).expect(201);
    await put('B-ABS', 'ABS-1', present).expect(201);
    await runQueuedJobs();

    expect(await sheetRow('ABS-0')).toMatchObject({ status: 'FLAGGED', flagReason: 'ABSENT_WITH_SHEET' });
    expect((await sheetRow('ABS-1')).status).toBe('CAPTURED');
    const events = await t.drainEvents();
    expect(events.filter((e) => e.type === 'SheetCaptured').map((e) => e.payload.candidateId)).toEqual(['C0000401']);
    expect(events.filter((e) => e.type === 'SheetFlagged').map((e) => [e.payload.candidateId, e.payload.reason])).toEqual([['C0000400', 'ABSENT_WITH_SHEET']]);
    await expectInvariantsOk();
  });

  it("absent candidate's sheet flagged not captured (attendance arrives late after capture)", async () => {
    const body = svg(spec('LATE-1', 'C0000410'));
    await register('B-LATE', [{ serial: 'LATE-1', body }]).expect(201);
    await put('B-LATE', 'LATE-1', body).expect(201);
    await runQueuedJobs();
    expect((await sheetRow('LATE-1')).status).toBe('CAPTURED');
    await t.drainEvents();

    const seq5 = attendanceEvent(5, [{ candidateId: 'C0000410', present: false }]);
    expect(await applyEvent(t.db, handlers.AttendanceRecorded, seq5)).toBe('applied');
    expect(await applyEvent(t.db, handlers.AttendanceRecorded, seq5)).toBe('duplicate');
    await applyEvent(t.db, handlers.AttendanceRecorded, attendanceEvent(4, [{ candidateId: 'C0000410', present: true }]));

    const row = await sheetRow('LATE-1');
    expect(row).toMatchObject({ status: 'FLAGGED', flagReason: 'ABSENT_WITH_SHEET' });
    const events = await t.drainEvents();
    expect(events.map((e) => [e.type, e.payload.reason, e.aggregateVersion])).toEqual([['SheetFlagged', 'ABSENT_WITH_SHEET', row.version]]);
    await expectInvariantsOk();

    // A later correction from the centre (seq 6: present after all) captures the sheet again.
    await applyEvent(t.db, handlers.AttendanceRecorded, attendanceEvent(6, [{ candidateId: 'C0000410', present: true }]));
    expect((await sheetRow('LATE-1')).status).toBe('CAPTURED');
    expect((await t.drainEvents()).map((e) => e.type)).toEqual(['SheetCaptured']);
    await expectInvariantsOk();
  });

  it("candidate cannot fetch another candidate's sheet", async () => {
    const mine = svg(spec('OWN-1', 'C0000500'));
    const theirs = svg(spec('OWN-2', 'C0000501'));
    await register('B-OWN', [{ serial: 'OWN-1', body: mine }, { serial: 'OWN-2', body: theirs }]).expect(201);
    await put('B-OWN', 'OWN-1', mine).expect(201);
    await put('B-OWN', 'OWN-2', theirs).expect(201);
    await runQueuedJobs();

    await request(app).get('/candidates/C0000501/sheet').set('authorization', candidate('C0000500')).expect(403);
    const me = await request(app).get('/sheets/me').set('authorization', candidate('C0000500'));
    expect(me.status).toBe(200);
    expect(me.body.sheets).toHaveLength(1);
    expect(me.body.sheets[0].serial).toBe('OWN-1');
    expect(me.body.sheets[0].imageUrl).toContain('OWN-1');
    expect(me.body.sheets[0].imageUrl).not.toContain('OWN-2');
    await request(app).get('/sheets/me').set('authorization', candidate('C0000999')).expect(404);
    await request(app).get('/sheets/me').set('authorization', hub).expect(403);
    await request(app).get('/candidates/C0000501/sheet').set('authorization', controller).expect(200);
  });

  it('upload protocol refuses a wrong hash, an undeclared serial and another hub', async () => {
    const body = svg(spec('PRT-1', 'C0000600'));
    await register('B-PRT', [{ serial: 'PRT-1', body }]).expect(201);
    await register('B-PRT', [{ serial: 'PRT-1', body }]).expect(200);
    await put('B-PRT', 'PRT-1', Buffer.concat([body, Buffer.from(' ')])).expect(422);
    await put('B-PRT', 'PRT-9', body).expect(404);
    await put('B-PRT', 'PRT-1', body, bearer(hubToken('H02'))).expect(403);
    await request(app).get('/batches/B-PRT/missing').set('authorization', bearer(hubToken('H02'))).expect(403);
    await put('B-PRT', 'PRT-1', body).expect(201);
    const stats = await request(app).get('/sheets/stats').set('authorization', controller);
    expect(stats.body).toMatchObject({ total: 1, byStatus: { UPLOADED: 1 } });
  });

  it('sweeper re-enqueues a sheet whose scan job was lost', async () => {
    const body = svg(spec('SWP-1', 'C0000700'));
    await register('B-SWP', [{ serial: 'SWP-1', body }]).expect(201);
    await put('B-SWP', 'SWP-1', body).expect(201);
    const id = scanJobId('SWP-1', sha256(body));
    await (await queue(queues.scanRead).getJob(id))!.remove();
    expect(await sweepUploaded(t.db)).toBe(0); // not 30 s old yet
    await clock.advance(31_000);
    expect(await sweepUploaded(t.db)).toBe(1);
    expect(await queue(queues.scanRead).getJob(id)).toBeTruthy();
    expect(await sweepUploaded(t.db)).toBe(0); // job pending: left alone
    await runQueuedJobs();
    expect((await sheetRow('SWP-1')).status).toBe('CAPTURED');
  });

  it('property: random uploads, duplicates, breaks, resumes and repeated jobs store each serial once and capture it once', async () => {
    // Two batches; P-4 is in both with the same image (a rescanned bundle sent under a new id). P-3 is unreadable.
    const serials = ['P-1', 'P-2', 'P-3', 'P-4', 'P-5', 'P-6'];
    const images = new Map(serials.map((s, i) => [s, svg(spec(s, `C00008${i}0`, { readable: s !== 'P-3' }))]));
    const batchesOf = [['P-1', 'P-2', 'P-3', 'P-4'], ['P-4', 'P-5', 'P-6']];
    const batchId = (b: number) => `B-PROP-${b}`;

    const b = fc.integer({ min: 0, max: 1 });
    const i = fc.integer({ min: 0, max: 3 });
    const s = fc.integer({ min: 0, max: 5 });
    const command = fc.oneof(
      fc.record({ k: fc.constant('register' as const), b }),
      fc.record({ k: fc.constant('upload' as const), b, i }),
      fc.record({ k: fc.constant('reupload' as const), b, i }),
      fc.record({ k: fc.constant('partialThenResume' as const), b, n: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ k: fc.constant('process' as const), s }),
      fc.record({ k: fc.constant('processTwice' as const), s }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 14 }), async (cmds) => {
        await t.reset();
        const registered = new Set<number>();
        const stored = new Set<string>();
        const registerBatch = async (bb: number) => {
          const res = await register(batchId(bb), batchesOf[bb].map((serial) => ({ serial, body: images.get(serial)! })));
          expect(res.status).toBe(registered.has(bb) ? 200 : 201);
          registered.add(bb);
        };
        const upload = async (bb: number, serial: string) => {
          const res = await put(batchId(bb), serial, images.get(serial)!);
          if (!registered.has(bb)) return expect(res.status).toBe(404);
          expect(res.status).toBe(stored.has(serial) ? 200 : 201);
          stored.add(serial);
        };
        const processSerial = async (serial: string, times: number) => {
          const job = await queue(queues.scanRead).getJob(scanJobId(serial, sha256(images.get(serial)!)));
          expect(Boolean(job)).toBe(stored.has(serial)); // every stored sheet has its job, nothing else does
          if (job) await Promise.all(Array.from({ length: times }, () => processScanJob(t.db, job.data, { attempt: 1, finalAttempt: false })));
        };
        const expectedMissing = (bb: number) => batchesOf[bb].filter((x) => !stored.has(x)).sort();

        for (const c of cmds) {
          if (c.k === 'register') await registerBatch(c.b);
          if (c.k === 'upload' || c.k === 'reupload') {
            const serial = batchesOf[c.b][c.i % batchesOf[c.b].length];
            await upload(c.b, serial);
            if (c.k === 'reupload') await upload(c.b, serial);
          }
          if (c.k === 'partialThenResume') {
            if (!registered.has(c.b)) await registerBatch(c.b);
            for (const serial of batchesOf[c.b].slice(0, c.n)) await upload(c.b, serial); // connection breaks after n
            const missing = (await request(app).get(`/batches/${batchId(c.b)}/missing`).set('authorization', hub)).body.missing;
            expect(missing).toEqual(expectedMissing(c.b));
            for (const serial of missing) await upload(c.b, serial);
          }
          if (c.k === 'process') await processSerial(serials[c.s], 1);
          if (c.k === 'processTwice') await processSerial(serials[c.s], 2);
        }

        for (const bb of registered) {
          expect((await request(app).get(`/batches/${batchId(bb)}/missing`).set('authorization', hub)).body.missing).toEqual(expectedMissing(bb));
        }
        expect(await t.db.$count(schema.sheets)).toBe(stored.size);
        for (const serial of stored) await processSerial(serial, 2);

        const rows = await t.db.select().from(schema.sheets);
        const captured = await t.drainEvents('SheetCaptured');
        const perSheet = new Map<string, number>();
        for (const e of captured) perSheet.set(e.payload.sheetId, (perSheet.get(e.payload.sheetId) ?? 0) + 1);
        for (const row of rows) expect([row.serial, perSheet.get(row.sheetId) ?? 0]).toEqual([row.serial, row.status === 'CAPTURED' ? 1 : 0]);
        expect(rows.filter((r) => r.status === 'CAPTURED').length).toBe([...stored].filter((x) => x !== 'P-3').length);
        await expectInvariantsOk();
      }),
      { numRuns: 30 },
    );
  });
});
