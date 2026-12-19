import { randomUUID } from 'node:crypto';
import { and, asc, gt, inArray, sql } from 'drizzle-orm';
import { Router } from 'express';
import { eventQueue, schemas, subscriptions, type EventEnvelope, type EventType, type ServiceName } from '@ph/contracts';
import type { Db } from './db';
import { outbox } from './tables';
import { clock } from './clock';
import { currentTraceId, recordSpan, runWithTrace } from './trace';
import { queue } from './jobs';
import type { Logger } from './logger';

let producerName: ServiceName | undefined;
export function setProducer(name: ServiceName) {
  producerName = name;
}

export interface NewEvent {
  type: EventType;
  /** Defaults to 1. A producer moves to a newer version deliberately (see contracts/events.ts). */
  version?: number;
  aggregateId: string;
  aggregateVersion?: number;
  payload: unknown;
  causationId?: string | null;
}

/**
 * Records an event in the outbox. MUST be called with the same transaction that makes the
 * state change it announces: if that transaction rolls back, the event never existed.
 */
export async function appendEvent(tx: Db, e: NewEvent): Promise<EventEnvelope> {
  const [env] = await appendEvents(tx, [e]);
  return env;
}

/** Same as appendEvent for many events at once (one multi-row insert per 1,000 events). */
export async function appendEvents(tx: Db, events: NewEvent[]): Promise<EventEnvelope[]> {
  const envelopes = events.map(buildEnvelope);
  for (let i = 0; i < envelopes.length; i += 1000) {
    const slice = envelopes.slice(i, i + 1000);
    await tx.insert(outbox).values(
      slice.map((envelope) => ({
        id: envelope.id,
        type: envelope.type,
        version: envelope.version,
        aggregateId: envelope.aggregateId,
        aggregateVersion: envelope.aggregateVersion,
        payload: envelope.payload as object,
        traceId: envelope.traceId,
        causationId: envelope.causationId,
        occurredAt: envelope.occurredAt,
      })),
    );
  }
  return envelopes;
}

function buildEnvelope(e: NewEvent): EventEnvelope {
  const producer = producerName ?? (process.env.SERVICE_NAME as ServiceName | undefined);
  if (!producer) throw new Error('setProducer() was not called');
  const version = e.version ?? 1;
  const schema = (schemas[e.type] as Record<number, { parse: (v: unknown) => unknown }>)[version];
  if (!schema) throw new Error(`Unknown event ${e.type} v${version}`);
  const payload = schema.parse(e.payload);
  const envelope: EventEnvelope = {
    id: randomUUID(),
    type: e.type,
    version,
    occurredAt: clock.nowIso(),
    producer,
    aggregateId: e.aggregateId,
    aggregateVersion: e.aggregateVersion ?? 1,
    traceId: currentTraceId(),
    causationId: e.causationId ?? null,
    payload,
  };
  return envelope;
}

type OutboxRow = {
  seq: string | number;
  id: string;
  type: EventType;
  version: number;
  aggregate_id: string;
  aggregate_version: number;
  payload: unknown;
  trace_id: string;
  causation_id: string | null;
  occurred_at: string | Date;
};

function toEnvelope(r: OutboxRow, producer: ServiceName): EventEnvelope & { seq: number } {
  return {
    seq: Number(r.seq),
    id: r.id,
    type: r.type,
    version: r.version,
    occurredAt: new Date(r.occurred_at).toISOString(),
    producer,
    aggregateId: r.aggregate_id,
    aggregateVersion: r.aggregate_version,
    traceId: r.trace_id,
    causationId: r.causation_id,
    payload: r.payload,
  };
}

/**
 * Publishes one batch of unpublished outbox rows to the `ev.<service>` queue of every
 * subscriber. The job id is the event id, so a re-publish after a crash between "add" and
 * "mark published" is ignored by the queue, and the consumer's inbox catches anything else.
 */
export async function relayOnce(db: Db, producer: ServiceName, batch = 500): Promise<number> {
  return db.transaction(async (tx) => {
    const res = await tx.execute(
      sql`select * from outbox where published_at is null order by seq limit ${batch} for update skip locked`,
    );
    const rows = (res as any).rows as OutboxRow[];
    if (rows.length === 0) return 0;
    const bySubscriber = new Map<ServiceName, EventEnvelope[]>();
    for (const row of rows) {
      const env = toEnvelope(row, producer);
      for (const sub of subscriptions[env.type] ?? []) {
        const list = bySubscriber.get(sub) ?? [];
        list.push(env);
        bySubscriber.set(sub, list);
      }
    }
    for (const [sub, list] of bySubscriber) {
      await queue(eventQueue(sub)).addBulk(list.map((env) => ({ name: env.type, data: env, opts: { jobId: env.id } })));
    }
    const seqs = rows.map((r) => Number(r.seq));
    await tx.update(outbox).set({ publishedAt: sql`now()` }).where(inArray(outbox.seq, seqs));
    for (const row of rows) runWithTrace(row.trace_id, () => recordSpan('event:published', { type: row.type, eventId: row.id, to: subscriptions[row.type] }));
    return rows.length;
  });
}

export function startOutboxRelay(opts: { db: Db; producer: ServiceName; logger: Logger; intervalMs?: number }): () => Promise<void> {
  let stopped = false;
  let running: Promise<void> | undefined;
  const loop = async () => {
    while (!stopped) {
      try {
        const n = await relayOnce(opts.db, opts.producer);
        if (n === 0) await new Promise((r) => setTimeout(r, opts.intervalMs ?? 200));
      } catch (err) {
        opts.logger.warn({ err: (err as Error).message }, 'outbox relay failed; retrying');
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  };
  running = loop();
  return async () => {
    stopped = true;
    await running;
  };
}

/** The service's own history, for rebuilding read models and back-filling new subscribers. */
export function feedRouter(db: Db, producer: ServiceName): Router {
  const r = Router();
  r.get('/internal/feed', async (req, res) => {
    const after = Number(req.query.after ?? 0);
    const limit = Math.min(Number(req.query.limit ?? 500), 1000);
    const types = typeof req.query.types === 'string' && req.query.types ? req.query.types.split(',') : null;
    const rows = await db
      .select()
      .from(outbox)
      .where(types ? and(gt(outbox.seq, after), inArray(outbox.type, types)) : gt(outbox.seq, after))
      .orderBy(asc(outbox.seq))
      .limit(limit);
    const events = rows.map((r) =>
      toEnvelope(
        {
          seq: r.seq, id: r.id, type: r.type as EventType, version: r.version, aggregate_id: r.aggregateId,
          aggregate_version: r.aggregateVersion, payload: r.payload, trace_id: r.traceId, causation_id: r.causationId,
          occurred_at: r.occurredAt,
        },
        producer,
      ),
    );
    res.json({ events, nextAfter: events.length ? events[events.length - 1].seq : after });
  });
  return r;
}
