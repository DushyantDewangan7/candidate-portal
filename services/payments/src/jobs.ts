import { and, eq, lt, sql } from 'drizzle-orm';
import { clock, type Db } from '@ph/platform';
import { refunds } from './schema';
import type { GatewayClient } from './gateway';
import { processRefund, reconcileOrder } from './core';
import { enqueueReconcile, enqueueRefund, JOB, minuteBucket, type ReconcileJob, type RefundJob } from './queues';

/** Unresolved work older than this (by clock.now()) is picked up by the sweep. */
export const SWEEP_AFTER_MS = 2 * 60_000;
/** When the gateway still says PENDING, ask again after these delays; after that the sweep keeps asking. */
export const FOLLOW_UP_DELAYS_MS = [5_000, 15_000, 45_000];

/**
 * What the sweep should nudge: orders with an attempt or a reported callback unresolved for more
 * than two minutes (by the system clock, so tests and the scenario runner can advance it), and
 * refunds still PENDING after that long.
 */
export async function findDueWork(db: Db): Promise<{ orderIds: string[]; refundIds: string[] }> {
  const cutoff = new Date(clock.now().getTime() - SWEEP_AFTER_MS).toISOString();
  const res = await db.execute(sql`
    select order_id from attempts where status = 'PENDING' and created_at < ${cutoff}
    union select id from fee_orders where status = 'PENDING' and created_at < ${cutoff}
    union select order_id from gateway_txns where status = 'REPORTED' and received_at < ${cutoff}
    limit 10000`);
  const orderIds = ((res as any).rows as { order_id: string }[]).map((r) => r.order_id);
  const due = await db
    .select({ id: refunds.id })
    .from(refunds)
    .where(and(eq(refunds.status, 'PENDING'), lt(refunds.createdAt, cutoff)))
    .limit(10000);
  return { orderIds, refundIds: due.map((r) => r.id) };
}

/** The repeatable job (every 60 s): enqueues the due work, at most once per item per minute. */
export async function sweep(db: Db): Promise<{ orders: number; refunds: number }> {
  const due = await findDueWork(db);
  const bucket = minuteBucket();
  for (const id of due.orderIds) await enqueueReconcile(id, { jobId: `sw-${id}-${bucket}` });
  for (const id of due.refundIds) await enqueueRefund(id, { jobId: `sw-rf-${id}-${bucket}` });
  return { orders: due.orderIds.length, refunds: due.refundIds.length };
}

/** The worker's processor for `payments.reconcile`. Tests call it directly with queued jobs. */
export async function processJob(db: Db, gw: GatewayClient, job: { name: string; data: unknown }): Promise<unknown> {
  switch (job.name) {
    case JOB.reconcile: {
      const data = job.data as ReconcileJob;
      const result = await reconcileOrder(db, gw, data.orderId);
      const round = data.round ?? 0;
      if (result.pendingAttempts > 0 && round < FOLLOW_UP_DELAYS_MS.length) {
        await enqueueReconcile(data.orderId, { round: round + 1, delayMs: FOLLOW_UP_DELAYS_MS[round], jobId: `fu-${data.orderId}-${round + 1}-${minuteBucket()}` });
      }
      return result;
    }
    case JOB.refund:
      return processRefund(db, gw, (job.data as RefundJob).refundId);
    case JOB.sweep:
      return sweep(db);
    default:
      throw new Error(`Unknown payments job ${job.name}`);
  }
}
