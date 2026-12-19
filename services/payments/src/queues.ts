import { queues } from '@ph/contracts';
import { clock, currentTraceId, queue } from '@ph/platform';

/**
 * All payments background work runs on one queue, `payments.reconcile`, under three job names.
 * Jobs carry only ids: the database rows (attempts, gateway_txns, refunds) are the truth, and the
 * sweep re-enqueues anything still open, so a lost job only delays work.
 */
export const JOB = { reconcile: 'reconcile', refund: 'refund', sweep: 'sweep' } as const;

export interface ReconcileJob {
  orderId: string;
  /** Follow-up number when the gateway still says PENDING (drives the back-off). */
  round?: number;
  traceId: string;
}
export interface RefundJob {
  refundId: string;
  traceId: string;
}

export const paymentsQueue = () => queue(queues.paymentsReconcile);

/** BullMQ job ids may not contain ':'. */
const safe = (s: string) => s.replace(/:/g, '_');

export async function enqueueReconcile(orderId: string, opts: { jobId?: string; delayMs?: number; round?: number } = {}): Promise<void> {
  const data: ReconcileJob = { orderId, round: opts.round ?? 0, traceId: currentTraceId() };
  await paymentsQueue().add(JOB.reconcile, data, {
    ...(opts.jobId ? { jobId: safe(opts.jobId) } : {}),
    ...(opts.delayMs ? { delay: opts.delayMs } : {}),
  });
}

export async function enqueueRefund(refundId: string, opts: { jobId?: string; delayMs?: number } = {}): Promise<void> {
  const data: RefundJob = { refundId, traceId: currentTraceId() };
  await paymentsQueue().add(JOB.refund, data, {
    jobId: safe(opts.jobId ?? `rf-${refundId}`),
    ...(opts.delayMs ? { delay: opts.delayMs } : {}),
  });
}

/** Minute bucket by the system clock, so one sweep per minute enqueues each item once. */
export const minuteBucket = () => Math.floor(clock.now().getTime() / 60_000);
