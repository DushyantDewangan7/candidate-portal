import type { Worker } from 'bullmq';
import { queues } from '@ph/contracts';
import { faults, startWorker, type Db } from '@ph/platform';
import { processScanJob } from './core';
import type { ScanJobData } from './queue';

/**
 * scan-worker: one job per stored sheet on `scan.read`. `crashAfter` (fault switch
 * `scan-worker`) kills the process after a sheet is written but before the job is acknowledged;
 * the redelivered job finds the sheet already processed and does nothing.
 */
export function startScanWorker(db: Db, opts: { concurrency?: number } = {}): Worker<ScanJobData> {
  return startWorker<ScanJobData>(
    queues.scanRead,
    async (job) => {
      const attempt = job.attemptsMade + 1;
      const outcome = await processScanJob(db, job.data, { attempt, finalAttempt: attempt >= (job.opts.attempts ?? 1) });
      await faults.tick('scan-worker');
      return outcome;
    },
    { concurrency: opts.concurrency ?? 4, component: 'scan-worker' },
  );
}
