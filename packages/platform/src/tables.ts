import { sql } from 'drizzle-orm';
import { bigserial, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Every service re-exports these two tables from its own schema.ts so they land in its own
 * database and migrations.
 *
 * outbox: written in the same transaction as the state change it announces. Rows are kept after
 * publishing: they are the service's history (GET /internal/feed) for rebuilds and back-fills.
 *
 * inbox: one row per event a service has applied. Inserting it is the first statement of every
 * handler's transaction, so a redelivered event is skipped.
 */
export const outbox = pgTable(
  'outbox',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    id: uuid('id').notNull().unique(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    aggregateVersion: integer('aggregate_version').notNull().default(1),
    payload: jsonb('payload').notNull(),
    traceId: text('trace_id').notNull(),
    causationId: text('causation_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'string' }).notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'string' }),
  },
  (t) => [index('outbox_unpublished_idx').on(t.seq).where(sql`published_at is null`)],
);

export const inbox = pgTable('inbox', {
  eventId: uuid('event_id').primaryKey(),
  type: text('type').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});
