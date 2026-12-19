import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, index, integer, jsonb, pgSequence, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
export { inbox, outbox } from '@ph/platform/src/tables';

/** Allocation run numbers: AR000001…. */
export const allocationRunSeq = pgSequence('allocation_run_seq', { startWith: 1 });

/**
 * Projection of ApplicationConfirmed: just what allocation needs. `seq` orders arrivals so a run
 * can record which candidates it saw (invariant: everyone up to that point holds a seat).
 * `assignment_version` goes up by one each time the candidate's seat changes; it is the
 * aggregateVersion of SeatAssigned, so consumers can drop an older assignment that arrives late.
 */
export const candidates = pgTable('candidates', {
  candidateId: text('candidate_id').primaryKey(),
  seq: bigserial('seq', { mode: 'number' }).notNull(),
  submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'string' }).notNull(),
  districtPrefs: jsonb('district_prefs').$type<string[]>().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
  assignmentVersion: integer('assignment_version').notNull().default(0),
  receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' }).notNull(),
});

export const centres = pgTable('centres', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  district: text('district').notNull(),
  address: text('address').notNull(),
  seatsPerShift: integer('seats_per_shift').notNull(),
  groundFloorSeats: integer('ground_floor_seats').notNull(),
  scribeSeats: integer('scribe_seats').notNull(),
  roomSize: integer('room_size').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true, mode: 'string' }),
  cancelReason: text('cancel_reason'),
});

/**
 * One row per physical seat per shift. A candidate holds a seat by being written into it, and
 * `candidate_id` is unique, so a centre-shift can never hold more candidates than it has rows
 * (I2) and nobody can hold two seats (I3).
 */
export const seats = pgTable(
  'seats',
  {
    id: text('id').primaryKey(),
    centreId: text('centre_id').notNull(),
    shiftId: text('shift_id').notNull(),
    seatNo: integer('seat_no').notNull(),
    room: text('room').notNull(),
    groundFloor: boolean('ground_floor').notNull(),
    scribeOk: boolean('scribe_ok').notNull(),
    candidateId: text('candidate_id').unique(),
  },
  (t) => [uniqueIndex('seats_centre_shift_no_uq').on(t.centreId, t.shiftId, t.seatNo), index('seats_free_idx').on(t.centreId).where(sql`candidate_id is null`)],
);

export type RunKind = 'FULL' | 'CENTRE_CANCELLED';
export type RunStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';

/**
 * Every allocation (FULL) and every cancellation reallocation is a run with its input and
 * output hashes. At most one FULL run is active at a time, and a centre has at most one
 * cancellation that has not failed, so a repeated request finds the existing run.
 */
export const allocationRuns = pgTable(
  'allocation_runs',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<RunKind>().notNull(),
    status: text('status').$type<RunStatus>().notNull(),
    centreId: text('centre_id'),
    reason: text('reason'),
    failureReason: text('failure_reason'),
    inputHash: text('input_hash'),
    outputHash: text('output_hash'),
    /** Candidates in the input (FULL) or displaced (CENTRE_CANCELLED). */
    candidates: integer('candidates'),
    assigned: integer('assigned'),
    /** Candidates whose seat changed, i.e. SeatAssigned events written. */
    changed: integer('changed'),
    outsidePreference: jsonb('outside_preference').$type<string[]>(),
    /** Highest candidates.seq the run saw. */
    candidateSeqMax: bigint('candidate_seq_max', { mode: 'number' }),
    requestedBy: text('requested_by').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'string' }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
  },
  (t) => [
    uniqueIndex('allocation_runs_one_active_full_uq').on(t.kind).where(sql`kind = 'FULL' and status in ('QUEUED', 'RUNNING')`),
    uniqueIndex('allocation_runs_one_cancel_per_centre_uq').on(t.centreId).where(sql`kind = 'CENTRE_CANCELLED' and status <> 'FAILED'`),
  ],
);

/**
 * The latest attendance report per centre and shift. Centres report offline and out of order;
 * the report with the highest centre sequence number wins whatever order they arrive in (C15).
 */
export const attendanceReports = pgTable(
  'attendance_reports',
  {
    centreId: text('centre_id').notNull(),
    shiftId: text('shift_id').notNull(),
    centreSeq: integer('centre_seq').notNull(),
    records: jsonb('records').$type<{ candidateId: string; present: boolean }[]>().notNull(),
    reportedBy: text('reported_by').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.centreId, t.shiftId] })],
);
