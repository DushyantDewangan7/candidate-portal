import { inArray, sql } from 'drizzle-orm';
import { queues } from '@ph/contracts';
import { clock, queue, raiseAlert, type Db } from '@ph/platform';
import { attempts, intents, type Channel } from './schema';
import { fallBack, isReleased, rowsOf, SMS_RECEIPT_TIMEOUT_MS, WHATSAPP_RECEIPT_TIMEOUT_MS } from './core';

/** Attempt ids per queue job: one SMS job is one second of the 100/s vendor cap. */
export const JOB_SIZE = 100;
const RELEASE_BATCH = 5000;
const ENQUEUE_BATCH = 10_000;
const SWEEP_BATCH = 5000;

export interface ChannelJob {
  attemptIds: number[];
  traceId: string;
}
export type ChannelEnqueue = (channel: Channel, jobs: ChannelJob[]) => Promise<void>;

export const channelQueue = (channel: Channel) => (channel === 'SMS' ? queues.notifySms : queues.notifyWhatsapp);

const defaultChannelEnqueue: ChannelEnqueue = async (channel, jobs) => {
  await queue(channelQueue(channel)).addBulk(jobs.map((data) => ({ name: 'send', data })));
};

/**
 * C1: WhatsApp first for everyone who has it, SMS for the rest at the vendor cap, each the
 * other's fallback. 'sms' sends SMS first to everyone (scenario 13: SMS with WhatsApp fallback).
 */
export type FirstChannelPolicy = 'auto' | 'sms';

export interface DispatchOptions {
  firstChannel?: FirstChannelPolicy;
  enqueue?: ChannelEnqueue;
}

/**
 * Dispatcher tick: releases due intents (their minute has come and, for results, the revision is
 * still armed) into a first attempt, then puts every attempt not yet in a queue into jobs of 100.
 * `for update skip locked` lets several replicas run it at once.
 */
export async function dispatchOnce(db: Db, opts: DispatchOptions = {}): Promise<{ released: number; enqueued: number }> {
  const released = await releaseDue(db, opts.firstChannel ?? 'auto');
  const enqueued = await enqueueQueued(db, opts.enqueue ?? defaultChannelEnqueue);
  return { released, enqueued };
}

async function releaseDue(db: Db, policy: FirstChannelPolicy): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await db.transaction(async (tx) => {
      const now = clock.nowIso();
      const due = rowsOf<{ id: string; has_whatsapp: boolean }>(
        await tx.execute(sql`
          select i.id, c.has_whatsapp
          from intents i
          join contacts c on c.candidate_id = i.candidate_id
          left join revisions r on r.revision_no = i.revision_no
          where i.status = 'PENDING' and i.release_at <= ${now}::timestamptz
            and (i.revision_no is null or (r.armed and r.visible_from <= ${now}::timestamptz))
          order by i.release_at, i.id
          limit ${RELEASE_BATCH}
          for update of i skip locked`),
      );
      if (due.length === 0) return 0;
      await tx
        .insert(attempts)
        .values(due.map((d) => ({
          intentId: Number(d.id),
          channel: (policy === 'sms' || !d.has_whatsapp ? 'SMS' : 'WHATSAPP') as Channel,
          status: 'QUEUED' as const,
          queuedAt: now,
        })))
        .onConflictDoNothing();
      await tx.update(intents).set({ status: 'SENDING' }).where(inArray(intents.id, due.map((d) => Number(d.id))));
      return due.length;
    });
    total += n;
    if (n < RELEASE_BATCH) return total;
  }
}

/**
 * Attempts are created in the database first and handed to the queue after; a crash in between
 * leaves rows with enqueued_at null, which the next tick enqueues. A job enqueued twice is harmless:
 * a worker sends only for attempts it moves QUEUED → SENT.
 */
async function enqueueQueued(db: Db, enqueue: ChannelEnqueue): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await db.transaction(async (tx) => {
      const rows = rowsOf<{ id: string; channel: Channel; trace_id: string }>(
        await tx.execute(sql`
          select a.id, a.channel, i.trace_id
          from attempts a join intents i on i.id = a.intent_id
          where a.status = 'QUEUED' and a.enqueued_at is null
          order by a.id
          limit ${ENQUEUE_BATCH}
          for update of a skip locked`),
      );
      if (rows.length === 0) return 0;
      for (const channel of ['WHATSAPP', 'SMS'] as const) {
        const list = rows.filter((r) => r.channel === channel);
        const jobs: ChannelJob[] = [];
        for (let i = 0; i < list.length; i += JOB_SIZE) {
          const chunk = list.slice(i, i + JOB_SIZE);
          jobs.push({ attemptIds: chunk.map((r) => Number(r.id)), traceId: chunk[0].trace_id });
        }
        if (jobs.length) await enqueue(channel, jobs);
      }
      await tx.update(attempts).set({ enqueuedAt: clock.nowIso() }).where(inArray(attempts.id, rows.map((r) => Number(r.id))));
      return rows.length;
    });
    total += n;
    if (n < ENQUEUE_BATCH) return total;
  }
}

/**
 * Sweeper tick: a SENT SMS with no receipt after 10 minutes, or a SENT WhatsApp after 30, is
 * TIMED_OUT and its intent falls back to the other channel (or is EXHAUSTED: alert with the count).
 */
export async function sweepOnce(db: Db): Promise<{ timedOut: number; queued: number; exhausted: number }> {
  const out = { timedOut: 0, queued: 0, exhausted: 0 };
  const limits: [Channel, number][] = [['SMS', SMS_RECEIPT_TIMEOUT_MS], ['WHATSAPP', WHATSAPP_RECEIPT_TIMEOUT_MS]];
  for (const [channel, timeoutMs] of limits) {
    for (;;) {
      const n = await db.transaction(async (tx) => {
        const now = clock.now();
        const cutoff = new Date(now.getTime() - timeoutMs).toISOString();
        const timed = rowsOf<{ intent_id: string }>(
          await tx.execute(sql`
            update attempts set status = 'TIMED_OUT', closed_at = ${now.toISOString()}::timestamptz,
              last_error = ${`no delivery receipt within ${timeoutMs / 60_000} min`}
            where id in (
              select id from attempts
              where status = 'SENT' and channel = ${channel} and sent_at < ${cutoff}::timestamptz
              order by sent_at limit ${SWEEP_BATCH}
              for update skip locked)
            returning intent_id`),
        );
        const fb = await fallBack(tx, [...new Set(timed.map((t) => Number(t.intent_id)))]);
        out.queued += fb.queued;
        out.exhausted += fb.exhausted;
        return timed.length;
      });
      out.timedOut += n;
      if (n < SWEEP_BATCH) break;
    }
  }
  if (out.exhausted > 0) {
    await raiseAlert('notifications.exhausted', `${out.exhausted} notifications reached no channel; the portal shows the result anyway`, { count: out.exhausted });
  }
  return out;
}

export interface DeptJob {
  departmentId: string;
  seq: number;
  attempt: number;
  traceId: string;
}
export type DeptEnqueue = (jobs: DeptJob[]) => Promise<void>;

/**
 * One job per (department, seq, attempt). A job still waiting or running keeps its id, so adding
 * it again is a no-op: one in flight per department. A finished job with the same id (a worker
 * that died after the queue recorded it) is cleared so the delivery is not stuck behind it.
 */
const defaultDeptEnqueue: DeptEnqueue = async (jobs) => {
  const q = queue(queues.webhookDept);
  for (const j of jobs) {
    const jobId = `dept_${j.departmentId}_${j.seq}_${j.attempt}`;
    const existing = await q.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state !== 'completed' && state !== 'failed') continue;
      await existing.remove();
    }
    await q.add('deliver', j, { jobId, attempts: 3 });
  }
};

/**
 * Department scheduler tick: per department, only its LOWEST pending seq, and only once its
 * revision is live (or it was voided) and its back-off has passed. A later seq never goes before
 * an earlier one is delivered, so departments see changes strictly in order.
 */
export async function scheduleDeptOnce(db: Db, opts: { enqueue?: DeptEnqueue } = {}): Promise<DeptJob[]> {
  const now = clock.now();
  const heads = rowsOf<{
    department_id: string; seq: number; attempts: number; next_attempt_at: string; voided: boolean; gave_up_at: string | null;
    trace_id: string; armed: boolean | null; visible_from: string | null;
  }>(
    await db.execute(sql`
      select distinct on (d.department_id) d.department_id, d.seq, d.attempts, d.next_attempt_at, d.voided, d.gave_up_at, d.trace_id, r.armed, r.visible_from
      from dept_deliveries d left join revisions r on r.revision_no = d.revision_no
      where d.status = 'PENDING'
      order by d.department_id, d.seq`),
  );
  const due = heads
    .filter((h) => !h.gave_up_at && new Date(h.next_attempt_at).getTime() <= now.getTime())
    .filter((h) => isReleased({ voided: h.voided }, h.armed === null ? null : { armed: h.armed, visibleFrom: h.visible_from }, now))
    .map((h) => ({ departmentId: h.department_id, seq: Number(h.seq), attempt: Number(h.attempts), traceId: h.trace_id }));
  if (due.length) await (opts.enqueue ?? defaultDeptEnqueue)(due);
  return due;
}

