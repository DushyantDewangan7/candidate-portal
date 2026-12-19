import { fileURLToPath } from 'node:url';
import { queues } from '@ph/contracts';
import {
  clock, closeQueues, createDb, createLogger, intEnv, migrateDb, onShutdown, setProducer, setTraceService, startWorker,
} from '@ph/platform';
import * as schema from './schema';
import { gatewayFromEnv } from './gateways';
import { processJob } from './jobs';
import { JOB, paymentsQueue } from './queues';

/**
 * Payments background work on `payments.reconcile`: reconcile (status queries → settle), refund
 * (gateway refund → DONE) and the sweep, a repeatable job every 60 s that re-enqueues anything
 * unresolved for more than two minutes by the system clock. Events it writes go out through the
 * outbox relay in main.ts.
 */
const SERVICE = 'payments' as const;
setProducer(SERVICE);
setTraceService('payments-worker');
const logger = createLogger('payments-worker');

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();

const gw = gatewayFromEnv();
const worker = startWorker(queues.paymentsReconcile, (job) => processJob(database.db, gw, job), {
  concurrency: intEnv('PAYMENTS_WORKER_CONCURRENCY', 4),
  component: 'payments-worker',
});
await paymentsQueue().upsertJobScheduler('payments-sweep', { every: 60_000 }, { name: JOB.sweep, data: {} });
logger.info('payments worker started');

onShutdown(async () => {
  await worker.close();
  await closeQueues();
  await database.pool.end();
}, logger);
