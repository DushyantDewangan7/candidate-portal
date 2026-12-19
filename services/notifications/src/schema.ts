import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique } from 'drizzle-orm/pg-core';
export { inbox, outbox } from '@ph/platform/src/tables';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });

export type Channel = 'SMS' | 'WHATSAPP';
export type IntentKind = 'RESULT' | 'CARD_REISSUED' | 'SELECTION';
export type IntentStatus = 'PENDING' | 'SENDING' | 'DELIVERED' | 'EXHAUSTED' | 'CANCELLED';
/** SKIPPED: a queued fallback that was never sent because another channel delivered first. */
export type AttemptStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED';

/** Who to tell and how: one row per confirmed application (ApplicationConfirmed). */
export const contacts = pgTable('contacts', {
  candidateId: text('candidate_id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  hasWhatsapp: boolean('has_whatsapp').notNull(),
  updatedAt: ts('updated_at').notNull(),
});

/**
 * Result revisions as scoring announced them. Messages for a revision go out only while it is
 * armed and its minute has come; a disarmed revision stays disarmed (scoring stages a new number).
 */
export const revisions = pgTable('revisions', {
  revisionNo: integer('revision_no').primaryKey(),
  visibleFrom: ts('visible_from'),
  armed: boolean('armed').notNull(),
  reason: text('reason'),
  stagedAt: ts('staged_at'),
  disarmedAt: ts('disarmed_at'),
  disarmReason: text('disarm_reason'),
});

/**
 * One thing to tell one candidate. UNIQUE(candidate_id, kind, ref) makes "the same notification"
 * a single row however often the causing event is delivered.
 */
export const intents = pgTable(
  'intents',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    candidateId: text('candidate_id').notNull(),
    kind: text('kind').$type<IntentKind>().notNull(),
    ref: text('ref').notNull(),
    revisionNo: integer('revision_no'),
    params: jsonb('params').$type<Record<string, unknown>>().notNull().default({}),
    /** Null while the revision's minute is not yet known (SelectionChanged before ResultRevisionStaged). */
    releaseAt: ts('release_at'),
    status: text('status').$type<IntentStatus>().notNull(),
    traceId: text('trace_id').notNull(),
    createdAt: ts('created_at').notNull(),
    closedAt: ts('closed_at'),
  },
  (t) => [
    unique('intents_candidate_kind_ref_uq').on(t.candidateId, t.kind, t.ref),
    index('intents_pending_idx').on(t.releaseAt, t.id).where(sql`status = 'PENDING'`),
    index('intents_revision_idx').on(t.revisionNo),
  ],
);

/**
 * One send of one intent on one channel. UNIQUE(intent_id, channel) is what makes "never the same
 * notification twice on one channel" structural: a second row for the channel cannot exist.
 */
export const attempts = pgTable(
  'attempts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    intentId: bigint('intent_id', { mode: 'number' }).notNull().references(() => intents.id),
    channel: text('channel').$type<Channel>().notNull(),
    status: text('status').$type<AttemptStatus>().notNull(),
    vendorMsgId: text('vendor_msg_id'),
    queuedAt: ts('queued_at').notNull(),
    /** Set once the attempt's id is in a queue job; null rows are (re)enqueued by the dispatcher. */
    enqueuedAt: ts('enqueued_at'),
    sentAt: ts('sent_at'),
    deliveredAt: ts('delivered_at'),
    closedAt: ts('closed_at'),
    lastError: text('last_error'),
  },
  (t) => [
    unique('attempts_intent_channel_uq').on(t.intentId, t.channel),
    unique('attempts_channel_vendor_msg_uq').on(t.channel, t.vendorMsgId),
    index('attempts_sent_idx').on(t.channel, t.sentAt).where(sql`status = 'SENT'`),
    index('attempts_unenqueued_idx').on(t.id).where(sql`status = 'QUEUED' and enqueued_at is null`),
  ],
);

/** Per-department sequence counter; the row lock on it serialises seq allocation. */
export const deptCounters = pgTable('dept_counters', {
  departmentId: text('department_id').primaryKey(),
  lastSeq: integer('last_seq').notNull(),
});

export interface DeptPayload {
  departmentId: string;
  seq: number;
  revisionNo: number;
  changes: { candidateId: string; from: string | null; to: string | null }[];
  /** Set when the revision was disarmed before its minute: delivered with no changes so the seq has no gap. */
  voided?: boolean;
  reason?: string | null;
}

/**
 * Signed webhook deliveries, strictly in seq order per department. Kept after delivery: they are
 * also the department's pull feed (GET /departments/me/events?after=).
 */
export const deptDeliveries = pgTable(
  'dept_deliveries',
  {
    departmentId: text('department_id').notNull(),
    seq: integer('seq').notNull(),
    revisionNo: integer('revision_no').notNull(),
    payload: jsonb('payload').$type<DeptPayload>().notNull(),
    voided: boolean('voided').notNull().default(false),
    status: text('status').$type<'PENDING' | 'DELIVERED'>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull(),
    firstAttemptAt: ts('first_attempt_at'),
    lastError: text('last_error'),
    traceId: text('trace_id').notNull(),
    createdAt: ts('created_at').notNull(),
    deliveredAt: ts('delivered_at'),
    /** Retried for 7 days without success: pushing stops (order would break), ops alerted, pull feed still serves it. */
    gaveUpAt: ts('gave_up_at'),
  },
  (t) => [
    primaryKey({ columns: [t.departmentId, t.seq] }),
    index('dept_deliveries_pending_idx').on(t.departmentId, t.seq).where(sql`status = 'PENDING'`),
  ],
);
