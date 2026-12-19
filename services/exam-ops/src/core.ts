import { and, eq, sql } from 'drizzle-orm';
import { shifts as shiftTable } from '@ph/contracts';
import { appendEvent, clock, type Db } from '@ph/platform';
import { allocationRuns, attendanceReports, centres, seats, type RunKind } from './schema';

export const SHIFT_IDS = Object.keys(shiftTable).sort(); // S1, S2, S3
const ROOMS_PER_FLOOR = 10;
const pad = (n: number, w: number) => String(n).padStart(w, '0');

export type Centre = typeof centres.$inferSelect;
export type Run = typeof allocationRuns.$inferSelect;
export type CentreInput = Pick<Centre, 'id' | 'name' | 'district' | 'address' | 'seatsPerShift' | 'groundFloorSeats' | 'scribeSeats' | 'roomSize'>;

/**
 * Physical seats of one centre for one shift. Seats 1..groundFloorSeats are on the ground floor
 * (rooms G-01, G-02, … of `roomSize` seats); the first `scribeSeats` of them can take a scribe.
 * The rest are upstairs, ten rooms a floor: F1-01 … F1-10, F2-01 ….
 */
export function seatRowsFor(c: CentreInput, shiftId: string): (typeof seats.$inferInsert)[] {
  const rows: (typeof seats.$inferInsert)[] = [];
  for (let n = 1; n <= c.seatsPerShift; n++) {
    const ground = n <= c.groundFloorSeats;
    let room: string;
    if (ground) {
      room = `G-${pad(Math.floor((n - 1) / c.roomSize) + 1, 2)}`;
    } else {
      const roomIdx = Math.floor((n - c.groundFloorSeats - 1) / c.roomSize);
      room = `F${Math.floor(roomIdx / ROOMS_PER_FLOOR) + 1}-${pad((roomIdx % ROOMS_PER_FLOOR) + 1, 2)}`;
    }
    rows.push({
      id: `${c.id}-${shiftId}-${pad(n, 4)}`,
      centreId: c.id,
      shiftId,
      seatNo: n,
      room,
      groundFloor: ground,
      scribeOk: ground && n <= c.scribeSeats,
      candidateId: null,
    });
  }
  return rows;
}

const sameDefinition = (a: CentreInput, b: CentreInput) =>
  a.name === b.name && a.district === b.district && a.address === b.address && a.seatsPerShift === b.seatsPerShift &&
  a.groundFloorSeats === b.groundFloorSeats && a.scribeSeats === b.scribeSeats && a.roomSize === b.roomSize;

/**
 * Creates centres and all their seat rows. Re-sending an identical centre is a no-op (seed
 * reruns); a different definition under an existing id is reported as a conflict, never applied.
 */
export async function createCentres(db: Db, list: CentreInput[]): Promise<{ created: string[]; unchanged: string[]; conflicts: string[] }> {
  return db.transaction(async (tx) => {
    const existing = new Map<string, Centre>();
    const ids = list.map((c) => c.id);
    if (ids.length) {
      const rows: Centre[] = await tx.select().from(centres).where(sql`${centres.id} = any(${sql.param(ids)}::text[])`);
      for (const r of rows) existing.set(r.id, r);
    }
    const created: string[] = [];
    const unchanged: string[] = [];
    const conflicts: string[] = [];
    const fresh: CentreInput[] = [];
    for (const c of list) {
      const e = existing.get(c.id);
      if (!e) fresh.push(c);
      else if (sameDefinition(e, c)) unchanged.push(c.id);
      else conflicts.push(c.id);
    }
    if (conflicts.length) return { created, unchanged, conflicts };
    const now = clock.nowIso();
    for (const c of fresh) {
      const inserted = await tx.insert(centres).values({ ...c, createdAt: now }).onConflictDoNothing().returning({ id: centres.id });
      if (!inserted.length) {
        unchanged.push(c.id); // created by a concurrent request a moment ago
        continue;
      }
      const rows = SHIFT_IDS.flatMap((s) => seatRowsFor(c, s));
      for (let i = 0; i < rows.length; i += 4000) await tx.insert(seats).values(rows.slice(i, i + 4000));
      created.push(c.id);
    }
    return { created, unchanged, conflicts };
  });
}

/** Run ids: AR000001, AR000002, … */
export async function nextRunId(db: Db): Promise<string> {
  const r = await db.execute(sql`select nextval('allocation_run_seq') as n`);
  return `AR${pad(Number((r as any).rows[0].n), 6)}`;
}

/**
 * Creates a QUEUED run, or returns the one already active: one FULL run at a time, and one
 * cancellation per centre. `created` tells the caller whether this request made it.
 */
export async function requestRun(
  db: Db,
  opts: { kind: RunKind; requestedBy: string; centreId?: string; reason?: string },
): Promise<{ run: Run; created: boolean }> {
  const id = await nextRunId(db);
  const inserted: Run[] = await db
    .insert(allocationRuns)
    .values({
      id,
      kind: opts.kind,
      status: 'QUEUED',
      centreId: opts.centreId ?? null,
      reason: opts.reason ?? null,
      requestedBy: opts.requestedBy,
      requestedAt: clock.nowIso(),
    })
    .onConflictDoNothing()
    .returning();
  if (inserted.length) return { run: inserted[0], created: true };
  const active: Run[] =
    opts.kind === 'FULL'
      ? await db.select().from(allocationRuns).where(sql`kind = 'FULL' and status in ('QUEUED', 'RUNNING')`)
      : await db.select().from(allocationRuns).where(sql`kind = 'CENTRE_CANCELLED' and status <> 'FAILED' and centre_id = ${opts.centreId}`);
  if (!active.length) throw new Error('Run conflicted but no active run found; retry');
  return { run: active[0], created: false };
}

export interface AttendanceInput {
  centreId: string;
  shiftId: string;
  centreSeq: number;
  records: { candidateId: string; present: boolean }[];
}

/**
 * Stores a centre's attendance report if its sequence number is higher than the one held.
 * The conditional upsert decides atomically, so two reports racing each other still end with
 * the higher sequence, and only the accepted one is announced.
 */
export async function recordAttendance(db: Db, input: AttendanceInput, reportedBy: string): Promise<{ accepted: boolean; centreSeq: number }> {
  return db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      insert into attendance_reports (centre_id, shift_id, centre_seq, records, reported_by, received_at)
      values (${input.centreId}, ${input.shiftId}, ${input.centreSeq}, ${JSON.stringify(input.records)}::jsonb, ${reportedBy}, ${clock.nowIso()})
      on conflict (centre_id, shift_id) do update
        set centre_seq = excluded.centre_seq, records = excluded.records, reported_by = excluded.reported_by, received_at = excluded.received_at
        where attendance_reports.centre_seq < excluded.centre_seq
      returning centre_seq`);
    if ((res as any).rows.length === 0) {
      const [held] = await tx
        .select({ centreSeq: attendanceReports.centreSeq })
        .from(attendanceReports)
        .where(and(eq(attendanceReports.centreId, input.centreId), eq(attendanceReports.shiftId, input.shiftId)));
      return { accepted: false, centreSeq: held?.centreSeq ?? input.centreSeq };
    }
    await appendEvent(tx, {
      type: 'AttendanceRecorded',
      aggregateId: `attendance:${input.centreId}:${input.shiftId}`,
      aggregateVersion: input.centreSeq,
      payload: input,
    });
    return { accepted: true, centreSeq: input.centreSeq };
  });
}
