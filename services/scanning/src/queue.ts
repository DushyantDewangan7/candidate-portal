import { and, asc, eq, lt } from 'drizzle-orm';
import { queues } from '@ph/contracts';
import { clock, currentTraceId, intEnv, queue, type Db } from '@ph/platform';
import { sheets } from './schema';

/** A corrupt file fails three reads, then is quarantined (S16). */
export const SCAN_ATTEMPTS = 3;

/** One job per stored image: re-enqueueing the same sheet (sweeper, duplicate upload) is a no-op. */
export const scanJobId = (serial: string, sha: string) => `${serial}-${sha.slice(0, 16)}`;

export interface ScanJobData {
  serial: string;
  sha256: string;
  traceId: string;
}

export async function enqueueScan(serial: string, sha256: string): Promise<void> {
  await queue(queues.scanRead).add(
    'read',
    { serial, sha256, traceId: currentTraceId() } satisfies ScanJobData,
    {
      jobId: scanJobId(serial, sha256),
      attempts: SCAN_ATTEMPTS,
      backoff: { type: 'exponential', delay: intEnv('SCAN_RETRY_DELAY_MS', 1000) },
      removeOnComplete: { count: 50_000 },
      removeOnFail: false,
    },
  );
}

/**
 * Makes sure an UPLOADED sheet has a live job. A job id that is still waiting, delayed or active
 * is left alone; one that failed on a transient error (S3 or database down for all three
 * attempts) is retried; a completed one (only if its run found nothing to do) is replaced.
 */
export async function ensureScanJob(serial: string, sha256: string): Promise<'enqueued' | 'retried' | 'pending'> {
  const job = await queue(queues.scanRead).getJob(scanJobId(serial, sha256));
  if (job) {
    const state = await job.getState();
    if (state === 'failed') {
      await job.retry('failed', { resetAttemptsMade: true });
      return 'retried';
    }
    if (state !== 'completed') return 'pending';
    await job.remove();
  }
  await enqueueScan(serial, sha256);
  return 'enqueued';
}

/**
 * The database is the truth for scan work: a sheet still UPLOADED 30 s (clock) after it was
 * stored gets its job back, whether the enqueue after the insert was lost or the job died.
 */
export async function sweepUploaded(db: Db, olderThanMs = 30_000, limit = 1000): Promise<number> {
  const cutoff = new Date(clock.now().getTime() - olderThanMs).toISOString();
  const stuck = await db
    .select({ serial: sheets.serial, sha256: sheets.sha256 })
    .from(sheets)
    .where(and(eq(sheets.status, 'UPLOADED'), lt(sheets.uploadedAt, cutoff)))
    .orderBy(asc(sheets.uploadedAt))
    .limit(limit);
  let touched = 0;
  for (const s of stuck) if ((await ensureScanJob(s.serial, s.sha256)) !== 'pending') touched++;
  return touched;
}
