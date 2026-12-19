import { sql } from 'drizzle-orm';
import { boolean, index, integer, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
export { inbox, outbox } from '@ph/platform/src/tables';

/**
 * What admit-cards knows about each candidate, built from events only: ApplicationConfirmed
 * (name, photo), PhotoUpdated (newer photo) and SeatAssigned (newer seat). The two versions are
 * kept so a stale event is recognised and ignored, and so a card can say which photo and seat it
 * was printed from. A row may be created by whichever of the three events arrives first.
 */
export const candidates = pgTable('candidates', {
  candidateId: text('candidate_id').primaryKey(),
  name: text('name'),
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
  seatVersion: integer('seat_version').notNull().default(0),
  centreId: text('centre_id'),
  centreName: text('centre_name'),
  district: text('district'),
  shiftId: text('shift_id'),
  room: text('room'),
  seatNo: integer('seat_no'),
  groundFloor: boolean('ground_floor'),
  scribe: boolean('scribe'),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true, mode: 'string' }),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
});

/**
 * Every admit card ever printed. A new photo or seat means a new version; the old one is
 * REVOKED, never edited. The database enforces both card invariants: no (candidate, version)
 * twice, and at most one ISSUED card per candidate (partial unique index).
 */
export const cards = pgTable(
  'cards',
  {
    id: uuid('id').primaryKey(),
    candidateId: text('candidate_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').$type<'ISSUED' | 'REVOKED'>().notNull(),
    /** Key in the admit-cards bucket: `<candidateId>/v<version>.pdf` (deterministic, so a retry overwrites). */
    pdfKey: text('pdf_key').notNull(),
    photoVersion: integer('photo_version').notNull(),
    seatVersion: integer('seat_version').notNull(),
    centreId: text('centre_id').notNull(),
    centreName: text('centre_name').notNull(),
    district: text('district').notNull(),
    shiftId: text('shift_id').notNull(),
    room: text('room').notNull(),
    seatNo: integer('seat_no').notNull(),
    reportingTime: text('reporting_time').notNull(),
    /** The bulk run that printed it, if any (urgent reissues have none). */
    runId: uuid('run_id'),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'string' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    unique('cards_candidate_version_uq').on(t.candidateId, t.version),
    uniqueIndex('cards_one_issued_uq').on(t.candidateId).where(sql`status = 'ISSUED'`),
  ],
);

/** A bulk generation run (S4). Counters are updated after each chunk, with an AdmitCardRunProgress event. */
export const runs = pgTable('runs', {
  id: uuid('id').primaryKey(),
  status: text('status').$type<'RUNNING' | 'COMPLETED'>().notNull(),
  total: integer('total').notNull(),
  done: integer('done').notNull(),
  chunkSize: integer('chunk_size').notNull(),
  chunks: integer('chunks').notNull(),
  /** Bumped with every progress event; it is that event's aggregateVersion. */
  progressSeq: integer('progress_seq').notNull(),
  requestedBy: text('requested_by'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
});

/**
 * The run's intent, one row per candidate, written with the run. The chunk job only carries ids;
 * these rows are the truth the sweeper and the gap check read.
 */
export const tasks = pgTable(
  'tasks',
  {
    runId: uuid('run_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    chunkNo: integer('chunk_no').notNull(),
    status: text('status').$type<'PENDING' | 'DONE'>().notNull(),
    doneAt: timestamp('done_at', { withTimezone: true, mode: 'string' }),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.candidateId] }),
    index('tasks_run_status_chunk_idx').on(t.runId, t.status, t.chunkNo),
    index('tasks_candidate_pending_idx').on(t.candidateId).where(sql`status = 'PENDING'`),
  ],
);
