import { fileURLToPath } from 'node:url';
import { queues } from '@ph/contracts';
import { clock, createDb, createLogger, intEnv, migrateDb, onShutdown, setProducer, setTraceService, startWorker } from '@ph/platform';
import * as schema from './schema';
import { markChunkFailed, runChunkJob, SCORING_WORKER, type ChunkJob } from './saga';

/**
 * scoring-worker: rescoring chunks from `scoring.chunk`. Any number can run; a killed worker's
 * chunk is redelivered (BullMQ stalled recovery) and rescored idempotently.
 * Crash switch: ops sets `crashAfter=<n>` on component `scoring-worker` → exits after n sheets.
 */
const SERVICE = 'scoring' as const;
setProducer(SERVICE);
setTraceService(SCORING_WORKER);
const logger = createLogger(SCORING_WORKER);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();

const worker = startWorker<ChunkJob>(queues.scoringChunk, (job) => runChunkJob(database.db, job), {
  concurrency: intEnv('SCORING_CONCURRENCY', 2),
  component: SCORING_WORKER,
  lockDuration: 30_000,
});
// Belt and braces: a job that failed for good without the job function seeing it.
worker.on('failed', (job, err) => {
  if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
    void markChunkFailed(database.db, job.data.runId, job.data.chunkNo, err?.message ?? 'failed').catch(() => {});
  }
});
logger.info({ queue: queues.scoringChunk, concurrency: intEnv('SCORING_CONCURRENCY', 2) }, 'scoring worker started');

onShutdown(async () => {
  await worker.close();
  await database.pool.end();
}, logger);
