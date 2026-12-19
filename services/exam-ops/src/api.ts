import { Router } from 'express';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { districtCodes, queues, shifts } from '@ph/contracts';
import { currentTraceId, HttpError, queue, requireAuth, type Db } from '@ph/platform';
import { allocationRuns, candidates, centres, seats } from './schema';
import { createCentres, recordAttendance, requestRun, SHIFT_IDS, type Run } from './core';
import { planCancellation, type AllocationJob } from './allocation';

const CentreBody = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_]{1,32}$/, 'Centre ids use letters, digits and _ only'),
    name: z.string().min(1).max(200),
    district: z.enum(districtCodes as [string, ...string[]]),
    address: z.string().max(500).default(''),
    seatsPerShift: z.number().int().min(1).max(9999),
    groundFloorSeats: z.number().int().min(0),
    scribeSeats: z.number().int().min(0),
    roomSize: z.number().int().min(1).max(500).default(24),
  })
  .refine((c) => c.groundFloorSeats <= c.seatsPerShift, 'groundFloorSeats cannot exceed seatsPerShift')
  .refine((c) => c.scribeSeats <= c.groundFloorSeats, 'Scribe seats are ground-floor seats: scribeSeats cannot exceed groundFloorSeats');
const CentresBody = z.object({ centres: z.array(CentreBody).min(1).max(2000) });
const CancelBody = z.object({ reason: z.string().min(3).max(500) });
const AttendanceBody = z.object({
  centreId: z.string().min(1),
  shiftId: z.enum(SHIFT_IDS as [string, ...string[]]),
  centreSeq: z.number().int().min(0),
  records: z.array(z.object({ candidateId: z.string().min(1), present: z.boolean() })).max(10_000),
});

export interface ApiDeps {
  /** Puts a run on the allocation queue; tests replace it to drive the worker by hand. */
  enqueue?: (job: AllocationJob) => Promise<void>;
}

const defaultEnqueue = async (job: AllocationJob) => {
  // jobId = runId: re-adding a run that is already queued is a no-op.
  await queue(queues.allocationRun).add('run', job, { jobId: job.runId });
};

/** A run without its (possibly long) list of out-of-preference candidates. */
const summary = ({ outsidePreference, ...run }: Run) => ({ ...run, outsidePreferenceCount: outsidePreference?.length ?? null });

const one = async <T>(rows: Promise<T[]>, what: string): Promise<T> => {
  const [row] = await rows;
  if (!row) throw new HttpError(404, 'not_found', `No such ${what}`);
  return row;
};

export function buildApi(db: Db, deps: ApiDeps = {}): Router {
  const r = Router();
  const enqueue = deps.enqueue ?? defaultEnqueue;
  const startRun = async (run: Run, created: boolean) => {
    if (created || run.status === 'QUEUED' || run.status === 'RUNNING') await enqueue({ runId: run.id, traceId: currentTraceId() });
  };

  // ------------------------------------------------------------------ centres and seats

  /** Bulk centre set-up: one seat row per physical seat per shift. */
  r.post('/centres', requireAuth('controller', 'ops'), async (req, res) => {
    const body = CentresBody.parse(req.body);
    const ids = body.centres.map((c) => c.id);
    if (new Set(ids).size !== ids.length) throw new HttpError(400, 'duplicate_ids', 'Centre ids repeat in the request');
    const result = await createCentres(db, body.centres);
    if (result.conflicts.length) {
      throw new HttpError(409, 'centre_exists', 'These centre ids exist with a different definition; nothing was created', { conflicts: result.conflicts });
    }
    res.status(result.created.length ? 201 : 200).json(result);
  });

  /** Centres with seats and assigned candidates per shift. */
  r.get('/centres', requireAuth('controller', 'ops', 'helpdesk'), async (req, res) => {
    const district = typeof req.query.district === 'string' ? req.query.district : undefined;
    const list = await db.select().from(centres).where(district ? eq(centres.district, district) : undefined).orderBy(centres.id);
    const occ = await db.execute(sql`
      select centre_id, shift_id, count(*)::int as seats, count(candidate_id)::int as assigned
      from seats group by centre_id, shift_id`);
    const byCentre = new Map<string, Record<string, { seats: number; assigned: number }>>();
    for (const o of (occ as any).rows) {
      const m = byCentre.get(o.centre_id) ?? {};
      m[o.shift_id] = { seats: o.seats, assigned: o.assigned };
      byCentre.set(o.centre_id, m);
    }
    res.json({
      centres: list.map((c) => {
        const shiftsOcc = byCentre.get(c.id) ?? {};
        const totals = Object.values(shiftsOcc).reduce((a, s) => ({ seats: a.seats + s.seats, assigned: a.assigned + s.assigned }), { seats: 0, assigned: 0 });
        return { ...c, status: c.cancelledAt ? 'CANCELLED' : 'OPEN', shifts: shiftsOcc, ...totals };
      }),
    });
  });

  /**
   * Cancellation preview: who would move where, computed exactly as the job will (same inputs,
   * same function), and the guarantee that nobody outside this centre moves.
   */
  r.get('/centres/:id/impact', requireAuth('controller', 'ops'), async (req, res) => {
    const centre = await one(db.select().from(centres).where(eq(centres.id, String(req.params.id))), 'centre');
    if (centre.cancelledAt) {
      res.json({ centreId: centre.id, cancelled: true, cancelledAt: centre.cancelledAt, displaced: 0, othersMoved: 0 });
      return;
    }
    const plan = await planCancellation(db, centre);
    const byShift: Record<string, number> = {};
    for (const d of plan.displaced) byShift[d.shiftId] = (byShift[d.shiftId] ?? 0) + 1;
    const base = { centreId: centre.id, centreName: centre.name, district: centre.district, cancelled: false, displaced: plan.displaced.length, byShift, othersMoved: 0, inputHash: plan.inputHash };
    if (!plan.result) {
      res.json({ ...base, feasible: false, reason: plan.failure, freeSeats: plan.freeSeats.length });
      return;
    }
    const seatById = new Map(plan.freeSeats.map((s) => [s.id, s]));
    const prevShift = new Map(plan.displaced.map((d) => [d.candidateId, d.shiftId]));
    const moves = new Map<string, { toCentreId: string; toCentreName: string; district: string; shiftId: string; count: number }>();
    let sameShift = 0;
    let sameDistrict = 0;
    for (const a of plan.result.assignments) {
      const s = seatById.get(a.seatId)!;
      if (s.shiftId === prevShift.get(a.candidateId)) sameShift++;
      if (s.district === centre.district) sameDistrict++;
      const key = `${s.centreId}|${s.shiftId}`;
      const m = moves.get(key) ?? { toCentreId: s.centreId, toCentreName: s.centreName, district: s.district, shiftId: s.shiftId, count: 0 };
      m.count++;
      moves.set(key, m);
    }
    res.json({
      ...base,
      feasible: true,
      sameShift,
      sameDistrict,
      outsidePreference: plan.result.outsidePreference.length,
      moves: [...moves.values()].sort((a, b) => b.count - a.count || a.toCentreId.localeCompare(b.toCentreId) || a.shiftId.localeCompare(b.shiftId)),
      outputHash: plan.result.outputHash,
    });
  });

  /** Cancels a centre (S3): a reallocation run moves only its candidates. Repeating it returns the same run. */
  r.post('/centres/:id/cancel', requireAuth('controller'), async (req, res) => {
    const { reason } = CancelBody.parse(req.body);
    const centre = await one(db.select().from(centres).where(eq(centres.id, String(req.params.id))), 'centre');
    const { run, created } = await requestRun(db, { kind: 'CENTRE_CANCELLED', centreId: centre.id, reason, requestedBy: req.user!.sub });
    await startRun(run, created);
    res.status(created ? 202 : 200).json({ run: summary(run), created });
  });

  // ------------------------------------------------------------------ allocation runs

  /** Starts a full allocation (S2). While one is queued or running, returns that one. */
  r.post('/allocation/runs', requireAuth('controller'), async (req, res) => {
    const { run, created } = await requestRun(db, { kind: 'FULL', requestedBy: req.user!.sub });
    await startRun(run, created);
    res.status(created ? 202 : 200).json({ run: summary(run), created });
  });

  r.get('/allocation/runs', requireAuth('controller', 'ops'), async (_req, res) => {
    const runs = await db.select().from(allocationRuns).orderBy(desc(allocationRuns.requestedAt), desc(allocationRuns.id)).limit(200);
    res.json({ runs: runs.map(summary) });
  });

  r.get('/allocation/runs/:id', requireAuth('controller', 'ops'), async (req, res) => {
    const run = await one(db.select().from(allocationRuns).where(eq(allocationRuns.id, String(req.params.id))), 'run');
    res.json({ ...run, outsidePreferenceCount: run.outsidePreference?.length ?? null });
  });

  // ------------------------------------------------------------------ attendance (S15)

  /** A centre's attendance for one shift. Only a higher centreSeq replaces what is held. */
  r.post('/attendance', requireAuth('invigilator', 'controller', 'ops'), async (req, res) => {
    const body = AttendanceBody.parse(req.body);
    const centre = await one(db.select().from(centres).where(eq(centres.id, body.centreId)), 'centre');
    if (centre.cancelledAt) throw new HttpError(409, 'centre_cancelled', 'This centre was cancelled; it has no candidates to report');
    const ids = body.records.map((x) => x.candidateId);
    const seated = ids.length
      ? await db
          .select({ candidateId: seats.candidateId })
          .from(seats)
          .where(and(eq(seats.centreId, body.centreId), eq(seats.shiftId, body.shiftId), sql`${seats.candidateId} = any(${sql.param(ids)}::text[])`))
      : [];
    const seatedSet = new Set(seated.map((s) => s.candidateId));
    const { accepted, centreSeq } = await recordAttendance(db, body, req.user!.sub);
    res.json({ accepted, centreSeq, notSeatedHere: ids.filter((id) => !seatedSet.has(id)) });
  });

  /** Which centre-shifts have reported attendance, and at which sequence number. */
  r.get('/attendance/status', requireAuth('controller', 'ops', 'invigilator'), async (req, res) => {
    const shiftId = typeof req.query.shiftId === 'string' ? req.query.shiftId : undefined;
    const rows = (
      (await db.execute(sql`
        select c.id as centre_id, c.name as centre_name, c.district, sh.shift_id,
               coalesce(o.seated, 0)::int as seated,
               a.centre_seq, a.received_at,
               (select count(*) from jsonb_array_elements(a.records) x where (x->>'present')::boolean)::int as present,
               (select count(*) from jsonb_array_elements(a.records) x where not (x->>'present')::boolean)::int as absent
        from centres c
        cross join unnest(${sql.param(SHIFT_IDS)}::text[]) as sh(shift_id)
        left join (select centre_id, shift_id, count(candidate_id) as seated from seats group by centre_id, shift_id) o
               on o.centre_id = c.id and o.shift_id = sh.shift_id
        left join attendance_reports a on a.centre_id = c.id and a.shift_id = sh.shift_id
        where c.cancelled_at is null ${shiftId ? sql`and sh.shift_id = ${shiftId}` : sql``}
        order by c.id, sh.shift_id`)) as any
    ).rows as any[];
    const centreShifts = rows.map((x) => ({
      centreId: x.centre_id,
      centreName: x.centre_name,
      district: x.district,
      shiftId: x.shift_id,
      seated: x.seated,
      reported: x.centre_seq !== null,
      centreSeq: x.centre_seq,
      receivedAt: x.received_at,
      present: x.centre_seq !== null ? x.present : null,
      absent: x.centre_seq !== null ? x.absent : null,
    }));
    const reported = centreShifts.filter((c) => c.reported).length;
    res.json({ total: centreShifts.length, reported, pending: centreShifts.length - reported, centreShifts });
  });

  // ------------------------------------------------------------------ seat lookups

  const seatOf = async (candidateId: string) => {
    const [row] = await db
      .select({
        candidateId: seats.candidateId, seatId: seats.id, centreId: seats.centreId, centreName: centres.name, district: centres.district,
        address: centres.address, shiftId: seats.shiftId, seatNo: seats.seatNo, room: seats.room, groundFloor: seats.groundFloor,
        scribe: candidates.needsScribe, assignmentVersion: candidates.assignmentVersion,
      })
      .from(seats)
      .innerJoin(centres, eq(centres.id, seats.centreId))
      .innerJoin(candidates, eq(candidates.candidateId, seats.candidateId))
      .where(eq(seats.candidateId, candidateId));
    if (!row) throw new HttpError(404, 'no_seat', 'No seat has been allocated yet');
    return { ...row, shift: shifts[row.shiftId] ?? null };
  };

  r.get('/seats/me', requireAuth('candidate'), async (req, res) => {
    const candidateId = req.user!.candidateId;
    if (!candidateId) throw new HttpError(404, 'no_seat', 'No seat has been allocated yet');
    res.json(await seatOf(candidateId));
  });

  r.get('/seats/:candidateId', requireAuth('helpdesk', 'controller', 'ops'), async (req, res) => {
    res.json(await seatOf(String(req.params.candidateId)));
  });

  /** Occupied seats in candidate order, paged by candidate id (scenario runner, hub simulator). */
  r.get('/seats', requireAuth('controller', 'ops'), async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 1000), 10_000);
    const after = String(req.query.after ?? '');
    const rows = await db
      .select({ candidateId: seats.candidateId, centreId: seats.centreId, shiftId: seats.shiftId, seatNo: seats.seatNo, room: seats.room })
      .from(seats)
      .where(and(sql`${seats.candidateId} is not null`, sql`${seats.candidateId} > ${after}`))
      .orderBy(seats.candidateId)
      .limit(limit);
    res.json({ seats: rows });
  });

  /** Counts for the seed tool, the runner and the controller's overview. */
  r.get('/stats', requireAuth('controller', 'ops', 'helpdesk'), async (_req, res) => {
    const one = async (q: ReturnType<typeof sql>) => Number(((await db.execute(q)) as any).rows[0].n);
    res.json({
      candidates: await one(sql`select count(*) as n from candidates`),
      seated: await one(sql`select count(*) as n from seats where candidate_id is not null`),
      seats: await one(sql`select count(*) as n from seats s join centres c on c.id = s.centre_id where c.cancelled_at is null`),
      accessibilityNeeded: await one(sql`select count(*) as n from candidates where needs_ground_floor or needs_scribe`),
      accessibilityMet: await one(sql`
        select count(*) as n from candidates c join seats s on s.candidate_id = c.candidate_id
        where (c.needs_ground_floor or c.needs_scribe) and s.ground_floor and (not c.needs_scribe or s.scribe_ok)`),
      centres: await one(sql`select count(*) as n from centres where cancelled_at is null`),
      cancelledCentres: await one(sql`select count(*) as n from centres where cancelled_at is not null`),
    });
  });

  return r;
}

