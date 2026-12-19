import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Worker } from 'bullmq';
import { queues } from '@ph/contracts';
import { clock, currentTraceId, departmentSecret, faults, raiseAlert, signWebhook, startWorker, type Db, type Logger } from '@ph/platform';
import { attempts, deptDeliveries, type Channel, type IntentKind } from './schema';
import { DEPT_RETRY_FOR_MS, deptBody, fallBack, hasEarlierPending, ids, messageText, rowsOf } from './core';
import { channelQueue, type ChannelJob, type DeptJob } from './loops';

const SEND_TIMEOUT_MS = 10_000;

export interface BatchResult {
  claimed: number;
  sent: number;
  skipped: number;
  rejected: number;
  /** Claimed but not accepted by the vendor (429 / vendor down): put back to QUEUED for the retry. */
  deferred: number;
  /** > 0: the vendor pushed back; the job must wait this long and run again. */
  retryAfterMs: number;
}

type Outcome = { kind: 'accepted'; msgId: string } | { kind: 'throttled'; retryAfterMs: number } | { kind: 'rejected'; error: string } | { kind: 'ambiguous'; error: string };

async function sendOne(vendorUrl: string, msg: { to: string; text: string; ref: string }): Promise<Outcome> {
  let res: Response;
  try {
    res = await fetch(`${vendorUrl}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trace-id': currentTraceId() },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    const code = (err as any)?.cause?.code;
    // Refused or unresolvable: the request never reached the vendor, so it is safe to send again.
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { kind: 'throttled', retryAfterMs: 5000 };
    // Timed out or cut mid-flight: the vendor may have accepted it. Not resent (see processChannelBatch).
    return { kind: 'ambiguous', error: String((err as Error)?.message ?? err) };
  }
  if (res.status === 429 || res.status >= 500) {
    const ra = Number(res.headers.get('retry-after'));
    return { kind: 'throttled', retryAfterMs: ra > 0 ? ra * 1000 : res.status === 429 ? 1000 : 5000 };
  }
  if (!res.ok) return { kind: 'rejected', error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
  const body = (await res.json().catch(() => ({}))) as { msgId?: string };
  if (!body.msgId) return { kind: 'ambiguous', error: 'accepted without a message id' };
  return { kind: 'accepted', msgId: body.msgId };
}

/**
 * Sends one queue job's attempts on one channel.
 *
 * 1. Claim: one conditional UPDATE moves QUEUED → SENT, only while the intent is still SENDING.
 *    Only claimed attempts are sent, so a job delivered twice (or two workers) cannot double-send.
 *    Attempts whose intent was already reached on the other channel become SKIPPED.
 * 2. Send each claimed attempt; record the vendor message id as soon as it is accepted.
 * 3. A 429 / 5xx / refused connection stops the batch: everything not accepted goes back to QUEUED
 *    and the caller makes the job wait (back-pressure; nothing is dropped).
 *
 * Trade-off, deliberately at-most-once per channel: once an attempt is SENT it is never sent again
 * on that channel. If the worker dies after the vendor accepted a message but before the vendor id
 * was written (or the call timed out with the outcome unknown), the attempt stays SENT, times out
 * (10 min SMS / 30 min WhatsApp) and falls back to the OTHER channel. A candidate may then get the
 * news on two channels, but never the same message twice on one: a duplicate is worse than a
 * fallback, and the portal shows the result regardless.
 */
export async function processChannelBatch(db: Db, channel: Channel, attemptIds: number[], opts: { vendorUrl: string; parallel?: number }): Promise<BatchResult> {
  const result: BatchResult = { claimed: 0, sent: 0, skipped: 0, rejected: 0, deferred: 0, retryAfterMs: 0 };
  if (attemptIds.length === 0) return result;
  const now = clock.nowIso();
  const claimed = rowsOf<{ id: string; intent_id: string; phone: string; kind: IntentKind; ref: string; params: Record<string, unknown> }>(
    await db.execute(sql`
      with claimed as (
        update attempts a set status = 'SENT', sent_at = ${now}::timestamptz
        from intents i
        where a.id = any(${ids(attemptIds)}) and a.status = 'QUEUED' and i.id = a.intent_id and i.status = 'SENDING'
        returning a.id, a.intent_id
      )
      select c.id, c.intent_id, ct.phone, i.kind, i.ref, i.params
      from claimed c join intents i on i.id = c.intent_id join contacts ct on ct.candidate_id = i.candidate_id`),
  );
  result.claimed = claimed.length;
  const skipped = await db.execute(sql`
    update attempts a set status = 'SKIPPED', closed_at = ${now}::timestamptz, last_error = 'reached on another channel first'
    from intents i
    where a.id = any(${ids(attemptIds)}) and a.status = 'QUEUED' and i.id = a.intent_id and i.status <> 'SENDING'`);
  result.skipped = Number((skipped as any).rowCount ?? 0);

  const deferred: number[] = [];
  const rejected: { id: number; error: string }[] = [];
  let next = 0;
  let stop = false;
  const component = channel === 'SMS' ? 'sms-worker' : 'whatsapp-worker';
  const lane = async () => {
    while (next < claimed.length) {
      const a = claimed[next++];
      const id = Number(a.id);
      if (stop) {
        deferred.push(id);
        continue;
      }
      const outcome = await sendOne(opts.vendorUrl, { to: a.phone, text: messageText(a.kind, a.ref, a.params ?? {}), ref: String(id) });
      if (outcome.kind === 'accepted') {
        result.sent++;
        // Crash point for fault drills: accepted by the vendor, vendor id not yet recorded.
        await faults.tick(component);
        await db.update(attempts).set({ vendorMsgId: sql`coalesce(${attempts.vendorMsgId}, ${outcome.msgId})` }).where(eq(attempts.id, id));
      } else if (outcome.kind === 'throttled') {
        stop = true;
        result.retryAfterMs = Math.max(result.retryAfterMs, outcome.retryAfterMs);
        deferred.push(id);
      } else if (outcome.kind === 'rejected') {
        rejected.push({ id, error: outcome.error });
      }
      // 'ambiguous': stays SENT with no vendor id; the sweeper times it out and falls back.
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.parallel ?? 10, claimed.length) }, lane));

  if (deferred.length) {
    // Only rows we know the vendor did not take: still SENT by us and without a vendor id.
    const back = await db
      .update(attempts)
      .set({ status: 'QUEUED', sentAt: null })
      .where(and(inArray(attempts.id, deferred), eq(attempts.status, 'SENT'), isNull(attempts.vendorMsgId)))
      .returning({ id: attempts.id });
    result.deferred = back.length;
  }
  if (rejected.length) {
    // The vendor refused the message outright (bad number…): fall back to the other channel now.
    const ex = await db.transaction(async (tx) => {
      const failed: number[] = [];
      for (const r of rejected) {
        const upd = await tx
          .update(attempts)
          .set({ status: 'FAILED', closedAt: clock.nowIso(), lastError: r.error })
          .where(and(eq(attempts.id, r.id), eq(attempts.status, 'SENT')))
          .returning({ intentId: attempts.intentId });
        if (upd[0]) failed.push(upd[0].intentId);
      }
      return (await fallBack(tx, failed)).exhausted;
    });
    result.rejected = rejected.length;
    if (ex > 0) await raiseAlert('notifications.exhausted', `${ex} notifications reached no channel`, { count: ex, channel });
  }
  return result;
}

export interface DeliverResult {
  outcome: 'delivered' | 'failed' | 'gave-up' | 'skipped';
  status?: number;
  error?: string;
}

/**
 * One webhook delivery. POST `${departmentUrl}/hooks/<id>` signed with the department's secret over
 * `t.body` (t = clock seconds). 2xx → DELIVERED. Anything else → retry after min(1 min × 2^(n-1), 1 h)
 * where n is the attempt number; after 7 days (clock) of failures, stop and alert. The department
 * can always catch up from the pull feed.
 */
export async function deliverDept(db: Db, job: Pick<DeptJob, 'departmentId' | 'seq'>, opts: { departmentUrl: string }): Promise<DeliverResult> {
  const key = and(eq(deptDeliveries.departmentId, job.departmentId), eq(deptDeliveries.seq, job.seq));
  const [d] = await db.select().from(deptDeliveries).where(key);
  if (!d || d.status !== 'PENDING' || d.gaveUpAt) return { outcome: 'skipped' };
  if (await hasEarlierPending(db, job.departmentId, job.seq)) return { outcome: 'skipped', error: 'an earlier seq is still pending' };
  const sentAt = clock.now();
  const body = deptBody(d, sentAt.toISOString());
  const signature = signWebhook(departmentSecret(d.departmentId), body, Math.floor(sentAt.getTime() / 1000));
  let status = 0;
  let error = '';
  try {
    const res = await fetch(`${opts.departmentUrl}/hooks/${encodeURIComponent(d.departmentId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ph-signature': signature, 'x-trace-id': currentTraceId() },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    status = res.status;
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (err) {
    error = String((err as Error)?.message ?? err);
  }
  const now = clock.now();
  const firstAt = d.firstAttemptAt ?? sentAt.toISOString();
  if (status >= 200 && status < 300) {
    await db
      .update(deptDeliveries)
      .set({ status: 'DELIVERED', deliveredAt: now.toISOString(), attempts: d.attempts + 1, firstAttemptAt: firstAt, lastError: null })
      .where(and(key, eq(deptDeliveries.status, 'PENDING')));
    return { outcome: 'delivered', status };
  }
  const n = d.attempts + 1;
  const delayMs = Math.min(60_000 * 2 ** (n - 1), 3_600_000);
  const giveUp = now.getTime() - new Date(firstAt).getTime() >= DEPT_RETRY_FOR_MS;
  await db
    .update(deptDeliveries)
    .set({
      attempts: n, firstAttemptAt: firstAt, lastError: error.slice(0, 500),
      nextAttemptAt: new Date(now.getTime() + delayMs).toISOString(),
      gaveUpAt: giveUp ? now.toISOString() : null,
    })
    .where(and(key, eq(deptDeliveries.status, 'PENDING')));
  if (giveUp) {
    await raiseAlert('notifications.department-unreachable', `Department ${d.departmentId} has not accepted seq ${d.seq} for 7 days; pushing stopped, pull feed still serves it`, {
      departmentId: d.departmentId, seq: d.seq, attempts: n,
    });
    return { outcome: 'gave-up', status, error };
  }
  return { outcome: 'failed', status, error };
}

/**
 * SMS / WhatsApp worker. The queue limiter paces jobs (SMS: one job of 100 per second across all
 * workers = the vendor's 100/s). When the vendor pushes back, the job goes back to the queue and
 * the whole queue pauses for the vendor's Retry-After (BullMQ manual rate limit: the job is not
 * failed and does not use up its retry attempts, so a long 429 spell cannot dead-letter messages).
 */
export function startChannelWorker(db: Db, channel: Channel, opts: { vendorUrl: string; limiter: { max: number; duration: number }; concurrency?: number; logger: Logger }): Worker<ChannelJob> {
  const worker: Worker<ChannelJob> = startWorker<ChannelJob>(
    channelQueue(channel),
    async (job) => {
      const r = await processChannelBatch(db, channel, job.data.attemptIds, { vendorUrl: opts.vendorUrl });
      if (r.retryAfterMs > 0) {
        opts.logger.info({ channel, deferred: r.deferred, sent: r.sent, retryAfterMs: r.retryAfterMs }, 'vendor pushed back; batch waits in the queue');
        await worker.rateLimit(r.retryAfterMs);
        throw Worker.RateLimitError();
      }
      return r;
    },
    { limiter: opts.limiter, concurrency: opts.concurrency ?? 1, component: channel === 'SMS' ? 'sms-worker' : 'whatsapp-worker' },
  );
  return worker;
}

/** Webhook worker: departments are independent, so several deliveries run at once (one per department). */
export function startWebhookWorker(db: Db, opts: { departmentUrl: string; concurrency?: number }): Worker<DeptJob> {
  return startWorker<DeptJob>(queues.webhookDept, (job) => deliverDept(db, job.data, opts), {
    concurrency: opts.concurrency ?? 8,
    component: 'webhook-worker',
  });
}
