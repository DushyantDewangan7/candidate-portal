import { sql } from 'drizzle-orm';
import { bigserial, check, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';
export { inbox, outbox } from '@ph/platform/src/tables';

export type Purpose = 'EXAM_FEE' | 'OBJECTION';
export type OrderStatus = 'CREATED' | 'PENDING' | 'PAID' | 'FAILED';
export type AttemptStatus = 'PENDING' | 'SUCCESS' | 'FAILED';
/** REPORTED: a callback said so. CONFIRMED: the status query lists it. REJECTED: the status query does not. */
export type TxnStatus = 'REPORTED' | 'CONFIRMED' | 'REJECTED';
export type LedgerKind = 'CHARGE' | 'DUPLICATE_CAPTURE' | 'DUPLICATE_REFUND' | 'OBJECTION_REFUND';
export type RefundKind = 'OBJECTION' | 'DUPLICATE';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });

/**
 * One order per (candidate, purpose, ref): a retry reuses it and never makes a second one.
 * `ref` is '' for the exam fee and the objection id for an objection fee.
 * CREATED → PENDING (an attempt is out) → PAID (status query confirmed a capture). An order whose
 * attempts all failed is FAILED and can be paid again; PAID is final.
 */
export const feeOrders = pgTable(
  'fee_orders',
  {
    id: text('id').primaryKey(),
    candidateId: text('candidate_id').notNull(),
    purpose: text('purpose').$type<Purpose>().notNull(),
    ref: text('ref').notNull().default(''),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').$type<OrderStatus>().notNull(),
    createdAt: ts('created_at').notNull(),
    paidAt: ts('paid_at'),
  },
  (t) => [
    unique('fee_orders_one_per_purpose').on(t.candidateId, t.purpose, t.ref),
    index('fee_orders_status_idx').on(t.status, t.createdAt),
    check('fee_orders_status_ck', sql`status in ('CREATED', 'PENDING', 'PAID', 'FAILED')`),
    check('fee_orders_purpose_ck', sql`purpose in ('EXAM_FEE', 'OBJECTION')`),
    check('fee_orders_amount_ck', sql`amount_paise > 0`),
  ],
);

/** One row per call to the gateway's /charge. The attempt id is what the gateway knows us by. */
export const attempts = pgTable(
  'attempts',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull().references(() => feeOrders.id),
    status: text('status').$type<AttemptStatus>().notNull(),
    createdAt: ts('created_at').notNull(),
    resolvedAt: ts('resolved_at'),
    /** A hosted-checkout gateway's id for this attempt (Dodo: the checkout session id); null for the simulator. */
    gatewayRef: text('gateway_ref'),
    /** Where the candidate completes this attempt on a hosted-checkout gateway. */
    checkoutUrl: text('checkout_url'),
  },
  (t) => [
    index('attempts_order_idx').on(t.orderId),
    index('attempts_pending_idx').on(t.createdAt).where(sql`status = 'PENDING'`),
    check('attempts_status_ck', sql`status in ('PENDING', 'SUCCESS', 'FAILED')`),
  ],
);

/**
 * Every gateway transaction we have heard of, from a callback or a status answer. The primary key
 * makes a repeated callback a no-op. Only CONFIRMED rows count as money taken.
 */
export const gatewayTxns = pgTable(
  'gateway_txns',
  {
    gatewayTxnId: text('gateway_txn_id').primaryKey(),
    orderId: text('order_id').notNull(),
    attemptId: text('attempt_id').notNull(),
    status: text('status').$type<TxnStatus>().notNull(),
    amountPaise: integer('amount_paise'),
    source: text('source').$type<'callback' | 'status' | 'seed'>().notNull(),
    raw: jsonb('raw').notNull(),
    receivedAt: ts('received_at').notNull(),
    confirmedAt: ts('confirmed_at'),
  },
  (t) => [
    index('gateway_txns_order_idx').on(t.orderId),
    index('gateway_txns_reported_idx').on(t.receivedAt).where(sql`status = 'REPORTED'`),
    check('gateway_txns_status_ck', sql`status in ('REPORTED', 'CONFIRMED', 'REJECTED')`),
  ],
);

/**
 * Money movements, all amounts positive (the kind gives the sign). The database itself refuses a
 * second CHARGE or a second OBJECTION_REFUND for an order, and the same capture recorded twice.
 * For DUPLICATE_* rows gateway_txn_id is the extra capture; for OBJECTION_REFUND the gateway refund id.
 */
export const ledger = pgTable(
  'ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: text('order_id').notNull(),
    kind: text('kind').$type<LedgerKind>().notNull(),
    gatewayTxnId: text('gateway_txn_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    at: ts('at').notNull(),
  },
  (t) => [
    uniqueIndex('ledger_one_charge_per_order').on(t.orderId).where(sql`kind = 'CHARGE'`),
    uniqueIndex('ledger_one_objection_refund_per_order').on(t.orderId).where(sql`kind = 'OBJECTION_REFUND'`),
    unique('ledger_kind_txn').on(t.kind, t.gatewayTxnId),
    index('ledger_order_idx').on(t.orderId),
    check('ledger_kind_ck', sql`kind in ('CHARGE', 'DUPLICATE_CAPTURE', 'DUPLICATE_REFUND', 'OBJECTION_REFUND')`),
    check('ledger_amount_ck', sql`amount_paise > 0`),
  ],
);

/**
 * Refunds we owe: one per upheld objection (UNIQUE objection_id) and one per extra capture
 * (UNIQUE captured_txn_id). The row is the intent; the refund worker drives it PENDING → DONE.
 * The idempotency key goes to the gateway, so a retry after a crash gets the same refund back.
 */
export const refunds = pgTable(
  'refunds',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<RefundKind>().notNull(),
    objectionId: text('objection_id').unique(),
    capturedTxnId: text('captured_txn_id').unique(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    candidateId: text('candidate_id').notNull(),
    orderId: text('order_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').$type<'PENDING' | 'DONE'>().notNull(),
    gatewayRefundId: text('gateway_refund_id'),
    createdAt: ts('created_at').notNull(),
    doneAt: ts('done_at'),
  },
  (t) => [
    index('refunds_pending_idx').on(t.createdAt).where(sql`status = 'PENDING'`),
    check('refunds_status_ck', sql`status in ('PENDING', 'DONE')`),
    check(
      'refunds_kind_ck',
      sql`(kind = 'OBJECTION' and objection_id is not null) or (kind = 'DUPLICATE' and captured_txn_id is not null)`,
    ),
  ],
);
