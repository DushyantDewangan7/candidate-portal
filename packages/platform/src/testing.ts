import { sql } from 'drizzle-orm';
import { databaseOf, type ServiceName, type EventEnvelope, type EventType } from '@ph/contracts';
import { createDb, migrateDb, type Database, type Db } from './db';
import { setProducer } from './outbox';
import { outbox } from './tables';
import { getRedis } from './redis';
import { clock } from './clock';

/**
 * Test harness for one service: its own database (migrated, emptied) and its own Redis db index,
 * so service test suites can run side by side without seeing each other's queues or clock.
 */
export async function setupServiceTest(opts: {
  service: ServiceName;
  schema: Record<string, unknown>;
  migrationsFolder: string;
  redisDb: number;
}): Promise<Database & { reset: () => Promise<void>; drainEvents: (type?: EventType) => Promise<EventEnvelope<any>[]> }> {
  const dbName = databaseOf[opts.service];
  const pgHost = process.env.PGHOST ?? 'localhost';
  const redisHost = process.env.REDIS_HOST ?? 'localhost';
  process.env.DATABASE_URL = `postgres://${dbName}:${dbName}_pw@${pgHost}:5432/${dbName}_test`;
  process.env.REDIS_URL = `redis://${redisHost}:6379/${opts.redisDb}`;
  process.env.SERVICE_NAME = opts.service;
  setProducer(opts.service);
  const database = createDb(opts.service, opts.schema);
  await migrateDb(database, opts.service, opts.migrationsFolder);
  const reset = async () => {
    const tables = ((await database.db.execute(
      sql`select tablename from pg_tables where schemaname = 'public'`,
    )) as any).rows.map((r: any) => `"${r.tablename}"`);
    if (tables.length) await database.db.execute(sql.raw(`truncate ${tables.join(', ')} restart identity cascade`));
    await getRedis().flushdb();
    await clock.reset();
    await clock.sync();
  };
  await reset();
  /** Returns (and marks published) the events written since the last drain, oldest first. */
  const drainEvents = async (type?: EventType) => {
    const rows = await database.db.execute(
      sql`update outbox set published_at = now() where published_at is null returning *`,
    );
    const events = ((rows as any).rows as any[])
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map((r) => ({
        id: r.id, type: r.type, version: r.version, occurredAt: new Date(r.occurred_at).toISOString(), producer: opts.service,
        aggregateId: r.aggregate_id, aggregateVersion: r.aggregate_version, traceId: r.trace_id, causationId: r.causation_id, payload: r.payload,
      })) as EventEnvelope<any>[];
    return type ? events.filter((e) => e.type === type) : events;
  };
  return { ...database, reset, drainEvents };
}

/** Builds an event envelope as if another service had published it. */
export function fakeEvent<P>(type: EventType, payload: P, extra: Partial<EventEnvelope<P>> = {}): EventEnvelope<P> {
  return {
    id: crypto.randomUUID(),
    type,
    version: 1,
    occurredAt: new Date().toISOString(),
    producer: 'registration',
    aggregateId: 'test',
    aggregateVersion: 1,
    traceId: 'tr_testtrace01',
    causationId: null,
    payload,
    ...extra,
  };
}

export type { Db };
export { outbox };
