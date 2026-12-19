import type { Worker } from 'bullmq';
import { eventQueue, latestVersion, schemas, upcasters, type EventEnvelope, type EventType, type ServiceName } from '@ph/contracts';
import type { Db } from './db';
import { inbox } from './tables';
import { startWorker } from './jobs';
import { recordSpan } from './trace';
import type { Logger } from './logger';

export type EventHandler = (e: EventEnvelope<any>, tx: Db) => Promise<void>;
/** A bare function reads the newest version; `{ version, handle }` pins the version it understands. */
export type HandlerSpec = EventHandler | { version: number; handle: EventHandler };

/**
 * Brings a payload to the version a handler understands: older payloads walk up the upcaster
 * chain; newer payloads are read with the older schema, which drops fields it does not know.
 */
export function adaptPayload(type: EventType, from: number, to: number, payload: unknown): unknown {
  let p: any = payload;
  if (from < to) {
    for (let v = from; v < to; v++) {
      const up = upcasters[type]?.[v];
      if (!up) throw new Error(`No upcaster for ${type} v${v} → v${v + 1}`);
      p = up(p);
    }
  }
  const schema = (schemas[type] as Record<number, { parse: (v: unknown) => unknown }>)[to];
  if (!schema) throw new Error(`No schema for ${type} v${to}`);
  return schema.parse(p);
}

/**
 * Applies an event at most once per service: the inbox insert and the handler's writes share one
 * transaction. A duplicate delivery inserts nothing and is skipped; a crash mid-handler rolls
 * both back and BullMQ redelivers the job.
 */
export async function applyEvent(db: Db, spec: HandlerSpec, env: EventEnvelope): Promise<'applied' | 'duplicate'> {
  const { version, handle } = typeof spec === 'function' ? { version: latestVersion(env.type), handle: spec } : spec;
  const payload = adaptPayload(env.type, env.version, version, env.payload);
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(inbox)
      .values({ eventId: env.id, type: env.type })
      .onConflictDoNothing()
      .returning({ id: inbox.eventId });
    if (inserted.length === 0) return 'duplicate' as const;
    await handle({ ...env, version, payload }, tx);
    return 'applied' as const;
  });
}

export function startEventConsumer(opts: {
  db: Db;
  service: ServiceName;
  handlers: Partial<Record<EventType, HandlerSpec>>;
  logger: Logger;
  concurrency?: number;
}): Worker {
  return startWorker<EventEnvelope>(
    eventQueue(opts.service),
    async (job) => {
      const env = job.data;
      const spec = opts.handlers[env.type];
      if (!spec) {
        opts.logger.debug({ type: env.type }, 'no handler; ignored');
        return 'ignored';
      }
      const outcome = await applyEvent(opts.db, spec, env);
      recordSpan(`event:${outcome}`, { type: env.type, version: env.version, eventId: env.id, consumer: opts.service });
      return outcome;
    },
    { concurrency: opts.concurrency ?? 4, component: `${opts.service}-events` },
  );
}
