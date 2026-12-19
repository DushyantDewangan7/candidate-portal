import { fileURLToPath } from 'node:url';
import type { Worker } from 'bullmq';
import { queues } from '@ph/contracts';
import {
  clock, closeQueues, createDb, createLogger, intEnv, migrateDb, onShutdown, raiseAlert, s3, setProducer, setTraceService, startWorker,
} from '@ph/platform';
import * as schema from './schema';
import { processUrgent, type UrgentJob } from './core';
import { processChunk, type ChunkJob } from './runs';

/**
 * admit-card-worker: two BullMQ workers in one process. The urgent queue (single-candidate
 * reissues after a photo or seat change) has its own concurrency, so a reissue never waits
 * behind 9 lakh bulk cards. Scale the process with `docker compose up --scale`.
 */
const SERVICE = 'admit-cards' as const;
const COMPONENT = 'admit-card-worker';
setProducer(SERVICE);
setTraceService(COMPONENT);
const logger = createLogger(COMPONENT);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();
await s3.ensureBuckets();

const urgent = startWorker<UrgentJob>(queues.admitCardUrgent, (job) => processUrgent(database.db, job.data), {
  concurrency: intEnv('ADMIT_CARD_URGENT_CONCURRENCY', 2),
  component: COMPONENT,
});
const bulk = startWorker<ChunkJob>(queues.admitCardBulk, (job) => processChunk(database.db, job.data), {
  concurrency: intEnv('ADMIT_CARD_BULK_CONCURRENCY', 2),
  component: COMPONENT,
});

/** A job that used up its attempts stays in the failed set (dead letters); tell ops. */
function alertOnDeadLetter(w: Worker, queueName: string) {
  w.on('failed', (job, err) => {
    if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
    void raiseAlert('dead-letter', `${queueName} job ${job.id} failed ${job.attemptsMade} times`, { queue: queueName, jobId: job.id, error: err?.message });
  });
}
alertOnDeadLetter(urgent, queues.admitCardUrgent);
alertOnDeadLetter(bulk, queues.admitCardBulk);
logger.info({ urgent: intEnv('ADMIT_CARD_URGENT_CONCURRENCY', 2), bulk: intEnv('ADMIT_CARD_BULK_CONCURRENCY', 2) }, 'admit-card workers started');

onShutdown(async () => {
  await Promise.all([urgent.close(), bulk.close()]);
  await closeQueues();
  await database.pool.end();
}, logger);
