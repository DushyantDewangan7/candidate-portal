// Platform tests use their own scratch database and Redis db 1, so they never touch service data.
process.env.DATABASE_URL = `postgres://platformtest:platformtest_pw@${process.env.PGHOST ?? 'localhost'}:5432/platformtest`;
process.env.REDIS_URL = `redis://${process.env.REDIS_HOST ?? 'localhost'}:6379/1`;
process.env.SERVICE_NAME ??= 'payments';

import { sql } from 'drizzle-orm';
import { createDb, type Database } from '../src/db';

export const DDL = sql`
  create table if not exists outbox (
    seq bigserial primary key, id uuid not null unique, type text not null, version int not null,
    aggregate_id text not null, aggregate_version int not null default 1, payload jsonb not null,
    trace_id text not null, causation_id text, occurred_at timestamptz not null, published_at timestamptz);
  create table if not exists inbox (event_id uuid primary key, type text not null, processed_at timestamptz not null default now());
  create table if not exists applied (event_id uuid primary key, candidate_id text not null);
`;

export async function freshDb(): Promise<Database> {
  const d = createDb('payments');
  await d.db.execute(DDL);
  await d.db.execute(sql`truncate outbox, inbox, applied`);
  return d;
}
