import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import fc from 'fast-check';
import { sql } from 'drizzle-orm';
import type { Express } from 'express';
import { applyEvent, closeQueues, closeRedis, createApp, createLogger, finishApp, getRedis, signToken } from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi } from '../src/api';
import { handlers } from '../src/handlers';
import { checkInvariants } from '../src/invariants';
import { processAllocationJob, type AllocationJob } from '../src/allocation';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let app: Express;
let enqueued: AllocationJob[] = [];

const bearer = (role: string, extra: Record<string, string> = {}) => `Bearer ${signToken({ sub: `u-${role}`, role: role as any, ...extra })}`;
const controller = bearer('controller');
const ops = bearer('ops');
const candidateToken = (candidateId: string) => bearer('candidate', { candidateId });

interface Cand {
  id: string;
  prefs?: string[];
  ground?: boolean;
  scribe?: boolean;
  at?: string;
}
let tick = 0;
async function confirm(list: Cand[]) {
  for (const c of list) {
    tick++;
    const payload = {
      candidateId: c.id, name: 'Test Candidate', dob: '2000-01-01', phone: '9000000000', hasWhatsapp: true,
      submittedAt: c.at ?? new Date(Date.UTC(2026, 9, 1) + tick * 60_000).toISOString(),
      districtPrefs: c.prefs ?? ['DT01', 'DT02', 'DT03'], deptPrefs: ['DEP01'],
      needsGroundFloor: c.ground ?? false, needsScribe: c.scribe ?? false, photoKey: 'p.svg', photoVersion: 1, feeMode: 'PAID',
    };
    await applyEvent(t.db, handlers.ApplicationConfirmed, fakeEvent('ApplicationConfirmed', payload, { aggregateId: `candidate:${c.id}` }));
  }
}

const centre = (id: string, district: string, seatsPerShift: number, groundFloorSeats = 0, scribeSeats = 0, roomSize = 4) => ({
  id, name: `Centre ${id}`, district, address: `${id} Main Road`, seatsPerShift, groundFloorSeats, scribeSeats, roomSize,
});
async function addCentres(list: ReturnType<typeof centre>[]) {
  const res = await request(app).post('/centres').set('authorization', ops).send({ centres: list });
  expect([200, 201]).toContain(res.status);
  return res.body;
}

async function runFull() {
  const res = await request(app).post('/allocation/runs').set('authorization', controller).send({});
  expect(res.status).toBe(202);
  return processAllocationJob(t.db, { runId: res.body.run.id });
}

async function cancelCentre(id: string, reason = 'Building declared unsafe') {
  const res = await request(app).post(`/centres/${id}/cancel`).set('authorization', controller).send({ reason });
  expect([200, 202]).toContain(res.status);
  return { response: res.body, outcome: await processAllocationJob(t.db, { runId: res.body.run.id }) };
}

type SeatView = { seatId: string; centreId: string; shiftId: string; groundFloor: boolean; scribeOk: boolean };
async function seatMap(): Promise<Map<string, SeatView>> {
  const rows = ((await t.db.execute(sql`select id, centre_id, shift_id, ground_floor, scribe_ok, candidate_id from seats where candidate_id is not null`)) as any).rows;
  return new Map(rows.map((r: any) => [r.candidate_id, { seatId: r.id, centreId: r.centre_id, shiftId: r.shift_id, groundFloor: r.ground_floor, scribeOk: r.scribe_ok }]));
}

async function expectInvariantsOk() {
  const results = await checkInvariants(t.db);
  expect(results.filter((r) => !r.ok)).toEqual([]);
}

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1).padStart(4, '0')}`);

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'exam-ops', schema, redisDb: 4,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  const logger = createLogger('exam-ops-test');
  app = createApp('exam-ops', logger);
  app.use(buildApi(t.db, { enqueue: async (job) => void enqueued.push(job) }));
  finishApp(app, logger);
});
beforeEach(async () => {
  enqueued = [];
  await t.reset();
});
afterAll(async () => {
  await t.pool.end();
  await closeQueues();
  await closeRedis();
});

describe('allocation', () => {
  it('run twice → identical outputHash and zero SeatAssigned on the second', async () => {
    await addCentres([centre('C01', 'DT01', 10, 3, 1), centre('C02', 'DT02', 10, 2), centre('C03', 'DT03', 8, 2, 1)]);
    const districts = ['DT01', 'DT02', 'DT03'];
    await confirm(
      ids('K', 40).map((id, i) => ({
        id, prefs: [districts[i % 3], districts[(i + 1) % 3], districts[(i + 2) % 3]], ground: i % 13 === 0, scribe: i === 7,
      })),
    );

    const first = await runFull();
    expect(first).toMatchObject({ status: 'COMPLETED', changed: 40 });
    expect(enqueued).toHaveLength(1);
    const events1 = await t.drainEvents();
    const assigned1 = events1.filter((e) => e.type === 'SeatAssigned');
    expect(assigned1).toHaveLength(40);
    expect(new Set(assigned1.map((e) => e.payload.candidateId)).size).toBe(40);
    for (const e of assigned1) expect(e).toMatchObject({ aggregateVersion: 1, payload: { reason: 'ALLOCATION', assignmentVersion: 1, runId: first.runId } });
    const done1 = events1.filter((e) => e.type === 'AllocationRunCompleted');
    expect(done1).toHaveLength(1);
    expect(done1[0].payload).toMatchObject({ runId: first.runId, kind: 'FULL', assigned: 40, outputHash: first.outputHash });
    const seatsAfterFirst = await seatMap();

    const second = await runFull();
    expect(second).toMatchObject({ status: 'COMPLETED', changed: 0, outputHash: first.outputHash });
    const events2 = await t.drainEvents();
    expect(events2.filter((e) => e.type === 'SeatAssigned')).toHaveLength(0);
    const done2 = events2.filter((e) => e.type === 'AllocationRunCompleted');
    expect(done2).toHaveLength(1);
    expect(done2[0].payload.inputHash).toBe(done1[0].payload.inputHash);
    expect(done2[0].payload.outputHash).toBe(done1[0].payload.outputHash);
    expect(await seatMap()).toEqual(seatsAfterFirst);

    const runs = await request(app).get('/allocation/runs').set('authorization', controller).expect(200);
    expect(runs.body.runs).toHaveLength(2);
    expect(runs.body.runs.map((r: any) => r.status)).toEqual(['COMPLETED', 'COMPLETED']);
    const detail = await request(app).get(`/allocation/runs/${first.runId}`).set('authorization', controller).expect(200);
    expect(detail.body).toMatchObject({ kind: 'FULL', candidates: 40, assigned: 40, changed: 40, outputHash: first.outputHash });
    await expectInvariantsOk();
  });

  it('no centre over capacity and accessibility met after a run', async () => {
    // 45 seats, 9 on the ground floor (3 with a scribe). The accessible candidates apply last.
    await addCentres([centre('C01', 'DT01', 5, 1, 1), centre('C02', 'DT01', 4, 2), centre('C03', 'DT02', 6, 0)]);
    await confirm(ids('N', 38).map((id) => ({ id, prefs: ['DT01', 'DT02', 'DT03'] })));
    await confirm(ids('G', 5).map((id) => ({ id, prefs: ['DT02', 'DT01', 'DT03'], ground: true })));
    await confirm(ids('S', 2).map((id) => ({ id, prefs: ['DT02', 'DT01', 'DT03'], ground: true, scribe: true })));

    const outcome = await runFull();
    expect(outcome).toMatchObject({ status: 'COMPLETED', changed: 45 });
    const held = await seatMap();
    expect(held.size).toBe(45);
    for (const id of [...ids('G', 5), ...ids('S', 2)]) expect(held.get(id)!.groundFloor).toBe(true);
    for (const id of ids('S', 2)) expect(held.get(id)!.scribeOk).toBe(true);

    const list = await request(app).get('/centres').set('authorization', controller).expect(200);
    for (const c of list.body.centres) {
      for (const shiftId of ['S1', 'S2', 'S3']) {
        expect(c.shifts[shiftId].seats).toBe(c.seatsPerShift);
        expect(c.shifts[shiftId].assigned).toBeLessThanOrEqual(c.seatsPerShift);
      }
    }
    expect(list.body.centres.reduce((n: number, c: any) => n + c.assigned, 0)).toBe(45);

    // Seat geometry: ground floor first in G- rooms, scribe seats among them, upstairs in F1- rooms.
    const rows = ((await t.db.execute(sql`select id, room, ground_floor, scribe_ok from seats where centre_id = 'C02' and shift_id = 'S1' order by seat_no`)) as any).rows;
    expect(rows.map((r: any) => [r.id, r.room, r.ground_floor, r.scribe_ok])).toEqual([
      ['C02-S1-0001', 'G-01', true, false], ['C02-S1-0002', 'G-01', true, false], ['C02-S1-0003', 'F1-01', false, false], ['C02-S1-0004', 'F1-01', false, false],
    ]);
    await expectInvariantsOk();
  });

  it('insufficient capacity fails the run without writing', async () => {
    await addCentres([centre('C01', 'DT01', 2, 1, 0)]); // 6 seats over three shifts
    await confirm(ids('K', 6).map((id) => ({ id })));
    expect(await runFull()).toMatchObject({ status: 'COMPLETED', changed: 6 });
    await t.drainEvents();
    const before = await seatMap();

    await confirm([{ id: 'K9999' }]);
    const failed = await runFull();
    expect(failed.status).toBe('FAILED');
    expect(failed.failureReason).toMatch(/7 candidates but only 6 seats/);
    expect(await t.drainEvents()).toHaveLength(0);
    expect(await seatMap()).toEqual(before);
    const [run] = (await request(app).get('/allocation/runs').set('authorization', controller).expect(200)).body.runs;
    expect(run).toMatchObject({ id: failed.runId, status: 'FAILED', outputHash: null });
    const alerts = (await getRedis().lrange('ph:alerts', 0, -1)).map((a) => JSON.parse(a));
    expect(alerts).toEqual([expect.objectContaining({ kind: 'allocation-failed', runId: failed.runId })]);

    // Accessible demand beyond the ground floor also fails before writing anything.
    await t.reset();
    await addCentres([centre('C01', 'DT01', 5, 1, 0)]);
    await confirm(ids('G', 4).map((id) => ({ id, ground: true })));
    expect((await runFull()).status).toBe('FAILED');
    expect((await seatMap()).size).toBe(0);
  });

  it('two workers on the same run allocate once', async () => {
    await addCentres([centre('C01', 'DT01', 6, 2, 1), centre('C02', 'DT02', 6, 2, 1)]);
    await confirm(ids('K', 20).map((id) => ({ id })));
    const res = await request(app).post('/allocation/runs').set('authorization', controller).send({}).expect(202);
    const again = await request(app).post('/allocation/runs').set('authorization', controller).send({}).expect(200);
    expect(again.body).toMatchObject({ created: false, run: { id: res.body.run.id } });
    const outcomes = await Promise.all([processAllocationJob(t.db, { runId: res.body.run.id }), processAllocationJob(t.db, { runId: res.body.run.id })]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['COMPLETED', 'SKIPPED']);
    expect(await t.drainEvents('SeatAssigned')).toHaveLength(20);
    expect((await processAllocationJob(t.db, { runId: res.body.run.id })).status).toBe('SKIPPED');
  });
});

describe('centre cancellation', () => {
  it('cancel centre moves only its candidates and keeps their shift when possible', async () => {
    await addCentres([centre('A01', 'DT01', 10, 2, 1), centre('B01', 'DT01', 10, 2, 1), centre('C01', 'DT02', 10, 2, 1)]);
    await confirm(ids('K', 24).map((id, i) => ({ id, prefs: ['DT01', 'DT02', 'DT03'], ground: i === 3 })));
    expect((await runFull()).status).toBe('COMPLETED');
    await t.drainEvents();
    const before = await seatMap();
    const inA = [...before].filter(([, s]) => s.centreId === 'A01').map(([id]) => id).sort();
    expect(inA.length).toBeGreaterThan(0);

    const impact = await request(app).get('/centres/A01/impact').set('authorization', controller).expect(200);
    expect(impact.body).toMatchObject({ centreId: 'A01', feasible: true, displaced: inA.length, sameShift: inA.length, sameDistrict: inA.length, othersMoved: 0 });
    expect(impact.body.moves.every((m: any) => m.toCentreId === 'B01')).toBe(true);

    const { response, outcome } = await cancelCentre('A01');
    expect(response.created).toBe(true);
    expect(outcome).toMatchObject({ status: 'COMPLETED', changed: inA.length });
    const events = await t.drainEvents();
    const moved = events.filter((e) => e.type === 'SeatAssigned');
    expect(moved.map((e) => e.payload.candidateId).sort()).toEqual(inA);
    for (const e of moved) {
      expect(e).toMatchObject({ aggregateVersion: 2, payload: { reason: 'CENTRE_CANCELLED', assignmentVersion: 2, centreId: 'B01' } });
      expect(e.payload.shiftId).toBe(before.get(e.payload.candidateId)!.shiftId);
    }
    expect(events.filter((e) => e.type === 'AllocationRunCompleted').map((e) => e.payload)).toEqual([
      expect.objectContaining({ kind: 'CENTRE_CANCELLED', assigned: inA.length, outputHash: outcome.outputHash }),
    ]);

    const after = await seatMap();
    expect(after.size).toBe(24);
    for (const [id, seat] of before) {
      if (inA.includes(id)) expect(after.get(id)!.centreId).not.toBe('A01');
      else expect(after.get(id)).toEqual(seat); // nobody else moved
    }
    expect(after.get('K0004')!.groundFloor).toBe(true);
    const list = await request(app).get('/centres').set('authorization', controller).expect(200);
    expect(list.body.centres.find((c: any) => c.id === 'A01')).toMatchObject({ status: 'CANCELLED', assigned: 0, cancelReason: 'Building declared unsafe' });

    // Repeating the cancellation returns the same run and writes nothing.
    const repeat = await cancelCentre('A01');
    expect(repeat.response).toMatchObject({ created: false, run: { id: response.run.id, status: 'COMPLETED' } });
    expect(repeat.outcome.status).toBe('SKIPPED');
    expect(await t.drainEvents()).toHaveLength(0);
    await expectInvariantsOk();

    // A later full run never seats anyone in the cancelled centre.
    expect((await runFull()).status).toBe('COMPLETED');
    expect([...(await seatMap()).values()].some((s) => s.centreId === 'A01')).toBe(false);
    await expectInvariantsOk();
  });

  it('cancellation without room elsewhere fails and leaves the centre open', async () => {
    await addCentres([centre('A01', 'DT01', 4), centre('B01', 'DT01', 1)]);
    await confirm(ids('K', 12).map((id) => ({ id })));
    expect((await runFull()).status).toBe('COMPLETED');
    await t.drainEvents();
    const before = await seatMap();
    const impact = await request(app).get('/centres/A01/impact').set('authorization', controller).expect(200);
    expect(impact.body.feasible).toBe(false);
    const { outcome } = await cancelCentre('A01');
    expect(outcome.status).toBe('FAILED');
    expect(await t.drainEvents()).toHaveLength(0);
    expect(await seatMap()).toEqual(before);
    const list = await request(app).get('/centres').set('authorization', controller).expect(200);
    expect(list.body.centres.find((c: any) => c.id === 'A01').status).toBe('OPEN');
    // Once there is room, a new cancellation request is accepted (the failed one does not block it).
    await addCentres([centre('D01', 'DT02', 10)]);
    const retry = await cancelCentre('A01');
    expect(retry.response.created).toBe(true);
    expect(retry.outcome.status).toBe('COMPLETED');
  });
});

describe('attendance', () => {
  it('attendance seq 3 then seq 2 keeps seq 3', async () => {
    await addCentres([centre('C01', 'DT01', 5)]);
    await confirm([{ id: 'K1' }, { id: 'K2' }]);
    await runFull();
    await t.drainEvents();
    const held = await seatMap();
    const invigilator = bearer('invigilator');
    const shiftId = held.get('K1')!.shiftId;
    const seq3 = { centreId: 'C01', shiftId, centreSeq: 3, records: [{ candidateId: 'K1', present: true }, { candidateId: 'K2', present: false }] };
    const seq2 = { centreId: 'C01', shiftId, centreSeq: 2, records: [{ candidateId: 'K1', present: false }, { candidateId: 'K2', present: true }] };

    const r3 = await request(app).post('/attendance').set('authorization', invigilator).send(seq3).expect(200);
    expect(r3.body).toMatchObject({ accepted: true, centreSeq: 3 });
    const r2 = await request(app).post('/attendance').set('authorization', invigilator).send(seq2).expect(200);
    expect(r2.body).toMatchObject({ accepted: false, centreSeq: 3 });
    const again = await request(app).post('/attendance').set('authorization', invigilator).send(seq3).expect(200);
    expect(again.body.accepted).toBe(false);

    const [stored] = ((await t.db.execute(sql`select centre_seq, records from attendance_reports`)) as any).rows;
    expect(stored).toEqual({ centre_seq: 3, records: seq3.records });
    const events = await t.drainEvents('AttendanceRecorded');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ aggregateVersion: 3, payload: seq3 });

    const status = await request(app).get('/attendance/status').set('authorization', controller).expect(200);
    expect(status.body).toMatchObject({ total: 3, reported: 1, pending: 2 });
    expect(status.body.centreShifts.find((c: any) => c.shiftId === shiftId)).toMatchObject({ reported: true, centreSeq: 3, present: 1, absent: 1 });

    await request(app).post('/attendance').set('authorization', candidateToken('K1')).send(seq3).expect(403);
  });

  it('racing reports end with the highest sequence', async () => {
    await addCentres([centre('C01', 'DT01', 5)]);
    const reports = [5, 1, 4, 2, 3].map((centreSeq) => ({ centreId: 'C01', shiftId: 'S2', centreSeq, records: [{ candidateId: `X${centreSeq}`, present: true }] }));
    const results = await Promise.all(reports.map((b) => request(app).post('/attendance').set('authorization', ops).send(b)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const [stored] = ((await t.db.execute(sql`select centre_seq from attendance_reports`)) as any).rows;
    expect(stored.centre_seq).toBe(5);
    const events = await t.drainEvents('AttendanceRecorded');
    expect(events.map((e) => e.payload.centreSeq)).toContain(5);
    expect(results.filter((r) => r.body.accepted).length).toBe(events.length);
  });
});

describe('centres and seat lookups', () => {
  it('re-sending a centre is a no-op; a different definition is refused', async () => {
    const first = await request(app).post('/centres').set('authorization', ops).send({ centres: [centre('C01', 'DT01', 5, 2, 1)] }).expect(201);
    expect(first.body.created).toEqual(['C01']);
    const same = await request(app).post('/centres').set('authorization', ops).send({ centres: [centre('C01', 'DT01', 5, 2, 1)] }).expect(200);
    expect(same.body.unchanged).toEqual(['C01']);
    await request(app).post('/centres').set('authorization', ops).send({ centres: [centre('C01', 'DT01', 6, 2, 1)] }).expect(409);
    await request(app).post('/centres').set('authorization', ops).send({ centres: [centre('C02', 'DT01', 5, 1, 2)] }).expect(400);
    await request(app).post('/centres').set('authorization', bearer('helpdesk')).send({ centres: [centre('C03', 'DT01', 5)] }).expect(403);
    const count = ((await t.db.execute(sql`select count(*)::int as n from seats`)) as any).rows[0].n;
    expect(count).toBe(15);
  });

  it('candidate sees only their own seat; helpdesk can look one up', async () => {
    await addCentres([centre('C01', 'DT01', 5, 1, 0)]);
    await confirm([{ id: 'K1' }, { id: 'K2' }]);
    await request(app).get('/seats/me').set('authorization', candidateToken('K1')).expect(404);
    await runFull();
    const mine = await request(app).get('/seats/me').set('authorization', candidateToken('K1')).expect(200);
    expect(mine.body).toMatchObject({ candidateId: 'K1', centreId: 'C01', centreName: 'Centre C01', district: 'DT01', assignmentVersion: 1 });
    expect(mine.body.shift).toHaveProperty('date');
    await request(app).get('/seats/K2').set('authorization', candidateToken('K1')).expect(403);
    const staff = await request(app).get('/seats/K2').set('authorization', bearer('helpdesk')).expect(200);
    expect(staff.body.candidateId).toBe('K2');
  });
});

// ---------------------------------------------------------------- property test

type Action =
  | { kind: 'confirm'; cands: { prefs: string[]; ground: boolean; scribe: boolean }[] }
  | { kind: 'centre'; district: string; seats: number; ground: number; scribe: number }
  | { kind: 'run' }
  | { kind: 'cancel'; pick: number };

const DISTRICTS = ['DT01', 'DT02', 'DT03'];
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    kind: fc.constant('confirm' as const),
    cands: fc.array(
      fc.record({
        prefs: fc.shuffledSubarray(DISTRICTS, { minLength: 3, maxLength: 3 }),
        ground: fc.integer({ min: 0, max: 7 }).map((x) => x === 0),
        scribe: fc.integer({ min: 0, max: 11 }).map((x) => x === 0),
      }),
      { minLength: 1, maxLength: 6 },
    ),
  }),
  fc
    .record({ district: fc.constantFrom(...DISTRICTS), seats: fc.integer({ min: 1, max: 5 }), ground: fc.integer({ min: 0, max: 5 }), scribe: fc.integer({ min: 0, max: 5 }) })
    .map(({ district, seats, ground, scribe }) => {
      const g = Math.min(ground, seats);
      return { kind: 'centre' as const, district, seats, ground: g, scribe: Math.min(scribe, g) };
    }),
  fc.constant({ kind: 'run' as const }),
  fc.record({ kind: fc.constant('cancel' as const), pick: fc.nat({ max: 20 }) }),
);

describe('property', () => {
  it('random confirms, centres, runs and cancellations keep seats single, open and held', { timeout: 180_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 1, maxLength: 10 }), async (actions) => {
        await t.reset();
        const confirmed: string[] = [];
        const centreIds: string[] = [];
        const allocated = new Set<string>();
        for (const action of actions) {
          const before = await seatMap();
          if (action.kind === 'confirm') {
            const list = action.cands.map((c, i) => ({ ...c, id: `P${String(confirmed.length + i + 1).padStart(4, '0')}` }));
            await confirm(list);
            confirmed.push(...list.map((c) => c.id));
          } else if (action.kind === 'centre') {
            const id = `PC${String(centreIds.length + 1).padStart(2, '0')}`;
            await addCentres([centre(id, action.district, action.seats, action.ground, action.scribe, 2)]);
            centreIds.push(id);
          } else if (action.kind === 'run') {
            const outcome = await runFull();
            if (outcome.status === 'COMPLETED') confirmed.forEach((id) => allocated.add(id));
            else expect(await seatMap()).toEqual(before); // a failed run writes nothing
          } else if (centreIds.length) {
            const target = centreIds[action.pick % centreIds.length];
            const { outcome } = await cancelCentre(target);
            const after = await seatMap();
            if (outcome.status !== 'COMPLETED') expect(after).toEqual(before);
            for (const [id, seat] of before) if (seat.centreId !== target) expect(after.get(id)).toEqual(seat); // only its candidates move
          }

          // After every step: each seat holds at most one candidate, nobody sits in a cancelled
          // centre, and everyone who has been allocated holds exactly one seat.
          const dupes = ((await t.db.execute(sql`select count(*)::int as n from (select candidate_id from seats where candidate_id is not null group by candidate_id having count(*) > 1) d`)) as any).rows[0].n;
          expect(dupes).toBe(0);
          const cancelledUsed = ((await t.db.execute(sql`select count(*)::int as n from seats s join centres c on c.id = s.centre_id where c.cancelled_at is not null and s.candidate_id is not null`)) as any).rows[0].n;
          expect(cancelledUsed).toBe(0);
          const held = await seatMap();
          for (const id of allocated) expect(held.has(id)).toBe(true);
          await expectInvariantsOk();
        }
      }),
      { numRuns: 30 },
    );
  });
});
