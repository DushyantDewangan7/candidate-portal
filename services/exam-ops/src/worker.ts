import { fileURLToPath } from 'node:url';
import { inArray } from 'drizzle-orm';
import { queues } from '@ph/contracts';
import {
  clock, closeQueues, createDb, createLogger, faults, migrateDb, onShutdown, queue, setProducer, setTraceService, startWorker,
} from '@ph/platform';
import * as schema from './schema';
import { processAllocationJob, type AllocationJob } from './allocation';

/**
 * allocation-worker: runs full allocations and centre-cancellation reallocations from the
 * `allocation.run` queue, one at a time. Concurrency 1 per process, and a Postgres advisory
 * lock inside the job, so two worker processes never allocate at once.
 */
const SERVICE = 'exam-ops' as const;
const COMPONENT = 'allocation-worker';
setProducer(SERVICE);
setTraceService(COMPONENT);
const logger = createLogger(COMPONENT);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();

const worker = startWorker<AllocationJob>(
  queues.allocationRun,
  async (job) => {
    const outcome = await processAllocationJob(database.db, job.data, {
      // `crashAfter` fault: die with every write staged but not committed; the retry redoes it.
      beforeCommit: () => faults.tick(COMPONENT),
    });
    logger.info({ ...outcome }, 'allocation run processed');
    return outcome;
  },
  // A full run computes for seconds without yielding; a long lock keeps it from being stolen
  // mid-run (and if it is, the advisory lock and the status re-check make the copy a no-op).
  { concurrency: 1, component: COMPONENT, lockDuration: 300_000 },
);

// A run whose job was lost (e.g. Redis restarted between the API's commit and its enqueue) is
// re-queued at start-up; the job id is the run id, so live jobs are not duplicated.
const pending = await database.db
  .select({ id: schema.allocationRuns.id })
  .from(schema.allocationRuns)
  .where(inArray(schema.allocationRuns.status, ['QUEUED', 'RUNNING']));
for (const r of pending) await queue(queues.allocationRun).add('run', { runId: r.id }, { jobId: r.id });
if (pending.length) logger.info({ runs: pending.map((r) => r.id) }, 're-queued unfinished runs');
logger.info('allocation worker ready');

onShutdown(async () => {
  await worker.close();
  await closeQueues();
  await database.pool.end();
}, logger);
