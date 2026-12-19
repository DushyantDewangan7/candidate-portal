import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { allocate, InsufficientCapacityError, reallocate, sha256Hex, stableStringify, type AllocCandidate, type AllocSeat, type Assignment } from '@ph/domain';
import { appendEvent, clock, raiseAlert, type Db } from '@ph/platform';
import { allocationRuns, candidates, centres, seats } from './schema';
import type { Centre, Run } from './core';

/** Job data on the `allocation.run` queue. */
export interface AllocationJob {
  runId: string;
  traceId?: string;
}

export interface RunOutcome {
  runId: string;
  status: 'COMPLETED' | 'FAILED' | 'SKIPPED';
  changed?: number;
  outputHash?: string;
  failureReason?: string;
}

/** One allocator at a time across every worker process (held until the run's transaction ends). */
const ALLOCATION_LOCK = sql`select pg_advisory_xact_lock(hashtext('exam-ops:allocation'))`;
const CHUNK = 5000;

interface SeatInfo extends AllocSeat {
  centreName: string;
  room: string;
}

type CandidateRow = typeof candidates.$inferSelect;

const toAllocCandidate = (c: CandidateRow): AllocCandidate => ({
  id: c.candidateId,
  submittedAt: new Date(c.submittedAt).toISOString(),
  districtPrefs: c.districtPrefs,
  needsGroundFloor: c.needsGroundFloor,
  needsScribe: c.needsScribe,
});

const seatInfoFields = {
  id: seats.id,
  centreId: seats.centreId,
  centreName: centres.name,
  district: centres.district,
  shiftId: seats.shiftId,
  seatNo: seats.seatNo,
  room: seats.room,
  groundFloor: seats.groundFloor,
  scribeOk: seats.scribeOk,
};

const toAllocSeat = (s: SeatInfo): AllocSeat => ({
  id: s.id, centreId: s.centreId, district: s.district, shiftId: s.shiftId, seatNo: s.seatNo, groundFloor: s.groundFloor, scribeOk: s.scribeOk,
});

function chunks<T>(list: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Writes seat changes: frees every seat the moving candidates hold, then gives each its new seat
 * (which must be free: anything else means the plan was computed on stale data, so the whole
 * transaction is abandoned). Bumps each mover's assignment version and announces it.
 */
async function applyMoves(
  tx: Db,
  moves: Assignment[],
  seatById: Map<string, SeatInfo>,
  needsScribe: Map<string, boolean>,
  runId: string,
  reason: 'ALLOCATION' | 'CENTRE_CANCELLED',
): Promise<void> {
  if (moves.length === 0) return;
  for (const part of chunks(moves)) {
    await tx.execute(sql`update seats set candidate_id = null where candidate_id = any(${sql.param(part.map((m) => m.candidateId))}::text[])`);
  }
  const versions = new Map<string, number>();
  for (const part of chunks(moves)) {
    const res = await tx.execute(sql`
      update seats s set candidate_id = u.cid
      from unnest(${sql.param(part.map((m) => m.seatId))}::text[], ${sql.param(part.map((m) => m.candidateId))}::text[]) as u(sid, cid)
      where s.id = u.sid and s.candidate_id is null`);
    if ((res as any).rowCount !== part.length) throw new Error(`Run ${runId}: ${part.length - (res as any).rowCount} target seats were not free`);
    const bumped = await tx.execute(sql`
      update candidates set assignment_version = assignment_version + 1
      where candidate_id = any(${sql.param(part.map((m) => m.candidateId))}::text[])
      returning candidate_id, assignment_version`);
    for (const r of (bumped as any).rows) versions.set(r.candidate_id, Number(r.assignment_version));
  }
  // One insert per event, in candidate order. Sequential on purpose: a transaction is one
  // connection, and pg does not allow overlapping queries on a connection.
  for (const m of moves) {
    const seat = seatById.get(m.seatId)!;
    const assignmentVersion = versions.get(m.candidateId)!;
    await appendEvent(tx, {
      type: 'SeatAssigned',
      aggregateId: `assignment:${m.candidateId}`,
      aggregateVersion: assignmentVersion,
      payload: {
        candidateId: m.candidateId,
        centreId: seat.centreId,
        centreName: seat.centreName,
        district: seat.district,
        shiftId: seat.shiftId,
        seatNo: seat.seatNo,
        room: seat.room,
        groundFloor: seat.groundFloor,
        scribe: needsScribe.get(m.candidateId) === true,
        assignmentVersion,
        runId,
        reason,
      },
    });
  }
}

async function finishRun(tx: Db, run: Run, values: Partial<Run>, assigned: number): Promise<void> {
  await tx.update(allocationRuns).set({ ...values, status: 'COMPLETED', assigned, finishedAt: clock.nowIso() }).where(eq(allocationRuns.id, run.id));
  await appendEvent(tx, {
    type: 'AllocationRunCompleted',
    aggregateId: `allocation-run:${run.id}`,
    payload: { runId: run.id, kind: run.kind, inputHash: values.inputHash!, outputHash: values.outputHash!, assigned },
  });
}

type Planned = { failed: string } | { failed?: undefined; outcome: RunOutcome };

/**
 * FULL run (S2): allocate everyone confirmed over every seat of open centres, then write only
 * the difference from the seats people hold now. Same input → same output → nothing written
 * except the run record.
 */
async function fullRun(tx: Db, run: Run): Promise<Planned> {
  const cands: CandidateRow[] = await tx.select().from(candidates).orderBy(asc(candidates.candidateId));
  const open: SeatInfo[] = await tx
    .select(seatInfoFields)
    .from(seats)
    .innerJoin(centres, eq(centres.id, seats.centreId))
    .where(isNull(centres.cancelledAt))
    .orderBy(asc(seats.id));
  let out: ReturnType<typeof allocate>;
  try {
    out = allocate({ candidates: cands.map(toAllocCandidate), seats: open.map(toAllocSeat) });
  } catch (err) {
    if (err instanceof InsufficientCapacityError) return { failed: err.message };
    throw err;
  }
  const held = await tx.select({ id: seats.id, candidateId: seats.candidateId }).from(seats).where(isNotNull(seats.candidateId));
  const current = new Map(held.map((h) => [h.candidateId!, h.id]));
  const moves = out.assignments.filter((a) => current.get(a.candidateId) !== a.seatId);
  await applyMoves(tx, moves, new Map(open.map((s) => [s.id, s])), new Map(cands.map((c) => [c.candidateId, c.needsScribe])), run.id, 'ALLOCATION');
  const values = {
    inputHash: out.inputHash,
    outputHash: out.outputHash,
    candidates: cands.length,
    changed: moves.length,
    outsidePreference: out.outsidePreference,
    candidateSeqMax: cands.reduce((m, c) => Math.max(m, c.seq), 0),
  };
  await finishRun(tx, run, values, out.assignments.length);
  return { outcome: { runId: run.id, status: 'COMPLETED', changed: moves.length, outputHash: out.outputHash } };
}

export interface CancellationPlan {
  centre: Centre;
  displaced: (CandidateRow & { seatId: string; shiftId: string })[];
  freeSeats: SeatInfo[];
  inputHash: string;
  result?: ReturnType<typeof reallocate>;
  failure?: string;
}

/**
 * Where a cancelled centre's candidates would go (C7): only they move, only into seats that are
 * free now in other open centres; same shift and district first. Used by the preview and the job.
 */
export async function planCancellation(db: Db, centre: Centre): Promise<CancellationPlan> {
  const displaced = await db
    .select({
      candidateId: candidates.candidateId, seq: candidates.seq, submittedAt: candidates.submittedAt, districtPrefs: candidates.districtPrefs,
      needsGroundFloor: candidates.needsGroundFloor, needsScribe: candidates.needsScribe, assignmentVersion: candidates.assignmentVersion,
      receivedAt: candidates.receivedAt, seatId: seats.id, shiftId: seats.shiftId,
    })
    .from(seats)
    .innerJoin(candidates, eq(candidates.candidateId, seats.candidateId))
    .where(eq(seats.centreId, centre.id))
    .orderBy(asc(candidates.candidateId));
  const freeSeats: SeatInfo[] = await db
    .select(seatInfoFields)
    .from(seats)
    .innerJoin(centres, eq(centres.id, seats.centreId))
    .where(and(isNull(centres.cancelledAt), ne(seats.centreId, centre.id), isNull(seats.candidateId)))
    .orderBy(asc(seats.id));
  const input = {
    displaced: displaced.map(toAllocCandidate),
    freeSeats: freeSeats.map(toAllocSeat),
    previous: Object.fromEntries(displaced.map((d) => [d.candidateId, { district: centre.district, shiftId: d.shiftId }])),
  };
  const inputHash = sha256Hex(stableStringify({ centreId: centre.id, ...input }));
  try {
    return { centre, displaced, freeSeats, inputHash, result: reallocate(input) };
  } catch (err) {
    if (err instanceof InsufficientCapacityError) return { centre, displaced, freeSeats, inputHash, failure: err.message };
    throw err;
  }
}

/** CENTRE_CANCELLED run (S3): cancel the centre and move its candidates, all in one transaction. */
async function cancellationRun(tx: Db, run: Run): Promise<Planned> {
  const [centre] = await tx.select().from(centres).where(eq(centres.id, run.centreId!));
  if (!centre) return { failed: `Unknown centre ${run.centreId}` };
  const plan = await planCancellation(tx, centre);
  if (plan.failure || !plan.result) return { failed: plan.failure ?? 'Reallocation failed' };
  await tx
    .update(centres)
    .set({ cancelledAt: clock.nowIso(), cancelReason: run.reason ?? 'cancelled' })
    .where(and(eq(centres.id, centre.id), isNull(centres.cancelledAt)));
  const moves = plan.result.assignments;
  await applyMoves(
    tx, moves, new Map(plan.freeSeats.map((s) => [s.id, s])), new Map(plan.displaced.map((d) => [d.candidateId, d.needsScribe])), run.id, 'CENTRE_CANCELLED',
  );
  const values = {
    inputHash: plan.inputHash,
    outputHash: plan.result.outputHash,
    candidates: plan.displaced.length,
    changed: moves.length,
    outsidePreference: plan.result.outsidePreference,
  };
  await finishRun(tx, run, values, moves.length);
  return { outcome: { runId: run.id, status: 'COMPLETED', changed: moves.length, outputHash: plan.result.outputHash } };
}

/**
 * The allocation worker's job. Safe to run twice, concurrently, or after a crash: the advisory
 * lock serialises allocators, the run status is re-read under the lock (a finished run is
 * skipped), and every write of the run, including its events, commits or rolls back together.
 * `beforeCommit` lets the worker inject a crash point (faults) after all writes are staged.
 */
export async function processAllocationJob(db: Db, job: AllocationJob, opts: { beforeCommit?: () => Promise<void> } = {}): Promise<RunOutcome> {
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, job.runId));
  if (!run) throw new Error(`Unknown allocation run ${job.runId}`);
  if (run.status === 'COMPLETED' || run.status === 'FAILED') return { runId: run.id, status: 'SKIPPED' };
  await db
    .update(allocationRuns)
    .set({ status: 'RUNNING', startedAt: clock.nowIso() })
    .where(and(eq(allocationRuns.id, run.id), eq(allocationRuns.status, 'QUEUED')));

  const outcome = await db.transaction(async (tx): Promise<RunOutcome> => {
    await tx.execute(ALLOCATION_LOCK);
    const [fresh] = await tx.select().from(allocationRuns).where(eq(allocationRuns.id, run.id));
    if (fresh.status === 'COMPLETED' || fresh.status === 'FAILED') return { runId: run.id, status: 'SKIPPED' };
    const planned = fresh.kind === 'FULL' ? await fullRun(tx, fresh) : await cancellationRun(tx, fresh);
    if (planned.failed !== undefined) {
      // Nothing of the plan was written; only the run is marked, so the controller sees why.
      await tx
        .update(allocationRuns)
        .set({ status: 'FAILED', failureReason: planned.failed, finishedAt: clock.nowIso() })
        .where(and(eq(allocationRuns.id, run.id), inArray(allocationRuns.status, ['QUEUED', 'RUNNING'])));
      return { runId: run.id, status: 'FAILED', failureReason: planned.failed };
    }
    await opts.beforeCommit?.();
    return planned.outcome;
  });

  if (outcome.status === 'FAILED') {
    await raiseAlert('allocation-failed', `Allocation run ${run.id} (${run.kind}) failed: ${outcome.failureReason}`, { runId: run.id, runKind: run.kind, centreId: run.centreId });
  }
  return outcome;
}
