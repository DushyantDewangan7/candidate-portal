import { sql } from 'drizzle-orm';
import { boolean, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
export { inbox, outbox } from '@ph/platform/src/tables';

/*
 * public-query is a read model. Every row here is derived from events of admit-cards and
 * scoring (or the results file a staging event points at), so the whole database can be
 * truncated and rebuilt from those services' feeds (POST /internal/rebuild).
 */

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });

export type CardStatus = 'VALID' | 'REPLACED' | 'WITHDRAWN';

/**
 * Admit cards as the public QR check sees them. Only masked, non-sensitive fields: never a photo,
 * date of birth or phone (C2, I10). The partial unique index makes "two valid cards for one
 * candidate" impossible in the database itself (I8).
 */
export const cards = pgTable(
  'cards',
  {
    cardId: text('card_id').primaryKey(),
    candidateId: text('candidate_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').$type<CardStatus>().notNull(),
    maskedName: text('masked_name').notNull(),
    centreId: text('centre_id').notNull(),
    centreName: text('centre_name').notNull(),
    shiftId: text('shift_id').notNull(),
    room: text('room').notNull(),
    seatNo: integer('seat_no').notNull(),
    issuedAt: ts('issued_at').notNull(),
    /** When the card stopped being valid (replaced by a newer version, or withdrawn). */
    revokedAt: ts('revoked_at'),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    uniqueIndex('cards_candidate_version_uq').on(t.candidateId, t.version),
    uniqueIndex('cards_one_valid_uq').on(t.candidateId).where(sql`status = 'VALID'`),
  ],
);

/** Bulk admit-card generation runs, for "your card is queued: 412 000 of 900 000 done" (S6). */
export const runs = pgTable('runs', {
  runId: text('run_id').primaryKey(),
  total: integer('total').notNull(),
  done: integer('done').notNull(),
  startedAt: ts('started_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
});

/**
 * Result revisions. A revision is served only when armed AND loaded AND visible_from <= now
 * (I6). A disarm is sticky: once armed = false the revision never shows. The descriptive
 * columns are nullable because a disarm can arrive before the staging event it cancels.
 */
export const revisions = pgTable('revisions', {
  revisionNo: integer('revision_no').primaryKey(),
  visibleFrom: ts('visible_from'),
  armed: boolean('armed').notNull(),
  /** True only in the same transaction that inserted all `count` result rows. */
  loaded: boolean('loaded').notNull(),
  reason: text('reason'),
  normalisationVersion: integer('normalisation_version'),
  keyVersions: jsonb('key_versions').$type<Record<string, number>>(),
  meritHash: text('merit_hash'),
  count: integer('count'),
  resultsObjectKey: text('results_object_key'),
  stagedAt: ts('staged_at'),
  disarmedAt: ts('disarmed_at'),
  disarmReason: text('disarm_reason'),
});

/** One row per candidate per revision, loaded from the staged JSONL file. Immutable. */
export const results = pgTable(
  'results',
  {
    revisionNo: integer('revision_no').notNull(),
    candidateId: text('candidate_id').notNull(),
    maskedName: text('masked_name').notNull(),
    /** Kept only to match the lookup form; never returned. */
    dob: text('dob').notNull(),
    shiftId: text('shift_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    imageKey: text('image_key').notNull(),
    imageSha256: text('image_sha256').notNull(),
    keyVersion: integer('key_version').notNull(),
    normalisationVersion: integer('normalisation_version').notNull(),
    rawQ: integer('raw_q').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    normalised: numeric('normalised', { precision: 10, scale: 2, mode: 'number' }).notNull(),
    rank: integer('rank').notNull(),
    selection: text('selection'),
  },
  (t) => [primaryKey({ columns: [t.revisionNo, t.candidateId] })],
);
