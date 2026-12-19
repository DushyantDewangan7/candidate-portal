import { sql } from 'drizzle-orm';
import { bigserial, boolean, index, integer, pgTable, primaryKey, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';
export { inbox, outbox } from '@ph/platform/src/tables';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });

export type SheetStatus = 'UPLOADED' | 'CAPTURED' | 'REVIEW' | 'FLAGGED' | 'QUARANTINED';
export type FlagReason = 'ABSENT_WITH_SHEET' | 'CONFLICT' | 'CORRUPT' | 'NEEDS_REVIEW';

/**
 * One upload batch from a hub. The manifest (serial + SHA-256 of every sheet) is registered
 * before any image, so "what is missing" is always answerable and resumes upload only that.
 * `manifestHash` makes re-registering idempotent: same manifest → 200, different → 409.
 */
export const batches = pgTable('batches', {
  batchId: text('batch_id').primaryKey(),
  hubId: text('hub_id').notNull(),
  manifestHash: text('manifest_hash').notNull(),
  expected: integer('expected').notNull(),
  createdAt: ts('created_at').notNull(),
});

export const manifestEntries = pgTable(
  'manifest_entries',
  {
    batchId: text('batch_id').notNull(),
    serial: text('serial').notNull(),
    sha256: text('sha256').notNull(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.serial] }), index('manifest_serial_idx').on(t.serial, t.sha256)],
);

/**
 * One row per physical answer sheet. `UNIQUE(serial)`: a serial is stored once, whichever batch
 * brought it, and the stored image is never replaced (a different image is a conflict row).
 * The image lives in bucket `sheets` at `<serial>/<sha256>.svg`, so no key is ever overwritten.
 *
 * Status: UPLOADED → (worker) CAPTURED | REVIEW | FLAGGED | QUARANTINED; REVIEW → (person)
 * CAPTURED | FLAGGED; CAPTURED ⇄ FLAGGED as attendance arrives. Every move is a conditional
 * update on the current status, and `version` is the event's aggregateVersion.
 */
export const sheets = pgTable(
  'sheets',
  {
    sheetId: text('sheet_id').primaryKey(),
    serial: text('serial').notNull().unique(),
    sha256: text('sha256').notNull(),
    imageKey: text('image_key').notNull(),
    batchId: text('batch_id').notNull(),
    hubId: text('hub_id').notNull(),
    status: text('status').$type<SheetStatus>().notNull(),
    flagReason: text('flag_reason').$type<FlagReason>(),
    candidateId: text('candidate_id'),
    shiftId: text('shift_id'),
    responses: text('responses'),
    source: text('source').$type<'MACHINE' | 'MANUAL'>(),
    version: integer('version').notNull().default(1),
    uploadedAt: ts('uploaded_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [index('sheets_status_idx').on(t.status, t.uploadedAt), index('sheets_candidate_idx').on(t.candidateId, t.shiftId)],
);

/** Same serial arrived with a different image (C17). Kept for the reviewer; never replaces the sheet. */
export const sheetConflicts = pgTable(
  'sheet_conflicts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    serial: text('serial').notNull(),
    batchId: text('batch_id').notNull(),
    existingSha: text('existing_sha').notNull(),
    newSha: text('new_sha').notNull(),
    imageKey: text('image_key').notNull(),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [unique('sheet_conflicts_serial_sha').on(t.serial, t.newSha)],
);

/** Files that failed to parse on every attempt (S16). The sheet row is QUARANTINED. */
export const quarantine = pgTable('quarantine', {
  serial: text('serial').primaryKey(),
  sheetId: text('sheet_id').notNull(),
  sha256: text('sha256').notNull(),
  error: text('error').notNull(),
  attempts: integer('attempts').notNull(),
  createdAt: ts('created_at').notNull(),
});

/** Human review queue (S8, C17). At most one open task per sheet. */
export const reviewTasks = pgTable(
  'review_tasks',
  {
    taskId: text('task_id').primaryKey(),
    sheetId: text('sheet_id').notNull(),
    kind: text('kind').$type<'UNREADABLE' | 'CONFLICT'>().notNull(),
    status: text('status').$type<'OPEN' | 'DONE'>().notNull(),
    createdAt: ts('created_at').notNull(),
    resolvedAt: ts('resolved_at'),
    resolvedBy: text('resolved_by'),
  },
  (t) => [uniqueIndex('review_tasks_open_idx').on(t.sheetId).where(sql`status = 'OPEN'`), index('review_tasks_status_idx').on(t.status, t.createdAt)],
);

/** Latest attendance snapshot per (centre, shift): only a higher centreSeq replaces it (C15). */
export const attendanceBatches = pgTable(
  'attendance_batches',
  {
    centreId: text('centre_id').notNull(),
    shiftId: text('shift_id').notNull(),
    centreSeq: integer('centre_seq').notNull(),
    recordedAt: ts('recorded_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.centreId, t.shiftId] })],
);

export const attendance = pgTable(
  'attendance',
  {
    candidateId: text('candidate_id').notNull(),
    shiftId: text('shift_id').notNull(),
    centreId: text('centre_id').notNull(),
    present: boolean('present').notNull(),
    centreSeq: integer('centre_seq').notNull(),
  },
  (t) => [primaryKey({ columns: [t.candidateId, t.shiftId] }), index('attendance_centre_idx').on(t.centreId, t.shiftId)],
);
