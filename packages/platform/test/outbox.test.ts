import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from './helpers';
import { sql } from 'drizzle-orm';
import { appendEvent, relayOnce, setProducer } from '../src/outbox';
import { applyEvent } from '../src/consumer';
import { queue, closeQueues } from '../src/jobs';
import { closeRedis, getRedis } from '../src/redis';
import type { Database } from '../src/db';
import type { EventEnvelope } from '@ph/contracts';

// FeePaid is consumed by `registration`, so the relay writes to ev.registration.
const feePaid = (candidateId: string) => ({
  type: 'FeePaid' as const,
  aggregateId: `candidate:${candidateId}`,
  payload: { candidateId, orderId: `o-${candidateId}`, amountPaise: 50_000, gatewayTxnId: `t-${candidateId}` },
});

let d: Database;

beforeAll(async () => {
  setProducer('payments');
  d = await freshDb();
  await getRedis().flushdb();
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await d.pool.end();
});

async function queuedEvents(): Promise<EventEnvelope[]> {
  const jobs = await queue('ev.registration').getJobs(['waiting', 'delayed', 'active', 'completed']);
  return jobs.map((j) => j.data as EventEnvelope);
}

describe('outbox', () => {
  it('event appended in a rolled-back transaction is never delivered', async () => {
    await expect(
      d.db.transaction(async (tx) => {
        await appendEvent(tx, feePaid('C-ROLLBACK'));
        throw new Error('business rule failed after the event was written');
      }),
    ).rejects.toThrow();
    await relayOnce(d.db, 'payments');
    const events = await queuedEvents();
    expect(events.find((e) => (e.payload as any).candidateId === 'C-ROLLBACK')).toBeUndefined();
  });

  it('committed event is relayed once to each subscriber and marked published', async () => {
    await d.db.transaction(async (tx) => {
      await appendEvent(tx, feePaid('C-1'));
    });
    expect(await relayOnce(d.db, 'payments')).toBe(1);
    expect(await relayOnce(d.db, 'payments')).toBe(0);
    const events = (await queuedEvents()).filter((e) => (e.payload as any).candidateId === 'C-1');
    expect(events).toHaveLength(1);
    expect(events[0].producer).toBe('payments');
    const pending = await d.db.execute(sql`select count(*)::int as n from outbox where published_at is null`);
    expect((pending as any).rows[0].n).toBe(0);
  });

  it('duplicate delivery runs the handler once', async () => {
    const env = (await queuedEvents()).find((e) => (e.payload as any).candidateId === 'C-1')!;
    let calls = 0;
    const handler = async (e: EventEnvelope<any>, tx: any) => {
      calls++;
      await tx.execute(sql`insert into applied (event_id, candidate_id) values (${e.id}, ${e.payload.candidateId})`);
    };
    const outcomes = await Promise.all([applyEvent(d.db, handler, env), applyEvent(d.db, handler, env), applyEvent(d.db, handler, env)]);
    expect(outcomes.filter((o) => o === 'applied')).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it('a handler that throws leaves no inbox row, so the retry applies it', async () => {
    const env = (await queuedEvents()).find((e) => (e.payload as any).candidateId === 'C-1')!;
    const fresh = { ...env, id: crypto.randomUUID() };
    await expect(applyEvent(d.db, async () => { throw new Error('crash mid-handler'); }, fresh)).rejects.toThrow();
    let calls = 0;
    expect(await applyEvent(d.db, async () => { calls++; }, fresh)).toBe('applied');
    expect(calls).toBe(1);
  });
});
