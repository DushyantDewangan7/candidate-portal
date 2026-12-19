import { Queue, Worker, type Job, type JobsOptions, type WorkerOptions } from 'bullmq';
import { bullConnection } from './redis';
import { newTraceId, recordSpan, runWithTrace } from './trace';
import { createLogger } from './logger';

const log = createLogger('jobs');
const queuesByName = new Map<string, Queue>();

export const defaultJobOptions: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: { count: 20_000 },
  removeOnFail: false, // failed jobs are the dead-letter list; ops can inspect and retry them
};

export function queue(name: string): Queue {
  let q = queuesByName.get(name);
  if (!q) {
    q = new Queue(name, { connection: bullConnection(), defaultJobOptions });
    queuesByName.set(name, q);
  }
  return q;
}

export interface StartWorkerOptions {
  concurrency?: number;
  limiter?: { max: number; duration: number };
  /** Name used for fault switches and spans; defaults to the queue name. */
  component?: string;
  lockDuration?: number;
}

/**
 * A BullMQ worker with the platform's conventions:
 * - runs each job inside the trace of the request or event that caused it (job.data.traceId)
 * - a killed worker's job is handed to another worker once its lock expires (stalled recovery)
 * - failures retry with exponential back-off; jobs that exhaust attempts stay in the failed set
 */
export function startWorker<T = any>(
  name: string,
  fn: (job: Job<T>) => Promise<unknown>,
  opts: StartWorkerOptions = {},
): Worker<T> {
  const component = opts.component ?? name;
  const workerOpts: WorkerOptions = {
    connection: bullConnection(),
    concurrency: opts.concurrency ?? 1,
    lockDuration: opts.lockDuration ?? 15_000,
    stalledInterval: 5_000,
    maxStalledCount: 5,
  };
  if (opts.limiter) workerOpts.limiter = opts.limiter;
  const worker = new Worker<T>(
    name,
    async (job) => {
      const traceId = ((job.data as any)?.traceId as string | undefined) ?? newTraceId();
      return runWithTrace(traceId, async () => {
        const started = Date.now();
        try {
          const result = await fn(job);
          recordSpan(`job:${name}`, { jobId: job.id, jobName: job.name, ms: Date.now() - started, attempt: job.attemptsMade + 1 });
          return result;
        } catch (err) {
          recordSpan(`job:${name}:failed`, { jobId: job.id, error: String((err as Error)?.message ?? err) });
          throw err;
        }
      });
    },
    workerOpts,
  );
  worker.on('failed', (job, err) => {
    log.warn({ queue: name, component, jobId: job?.id, attempts: job?.attemptsMade, err: err?.message }, 'job failed');
  });
  worker.on('error', (err) => log.error({ queue: name, err: err.message }, 'worker error'));
  return worker;
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queuesByName.values()].map((q) => q.close().catch(() => {})));
  queuesByName.clear();
}
