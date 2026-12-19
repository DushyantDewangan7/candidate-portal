import { fileURLToPath } from 'node:url';
import type { Worker } from 'bullmq';
import { clock, closeQueues, createDb, createLogger, env, intEnv, migrateDb, onShutdown, setProducer, setTraceService } from '@ph/platform';
import * as schema from './schema';
import { startChannelWorker, startWebhookWorker } from './senders';

/**
 * Delivery workers: WORKERS=sms,whatsapp,webhook (default all). Several processes may run each;
 * the SMS limiter is per queue, so 100/s holds across all of them.
 */
const SERVICE = 'notifications' as const;
setProducer(SERVICE);
setTraceService(`${SERVICE}-worker`);
const logger = createLogger(`${SERVICE}-worker`);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();

const enabled = new Set(env('WORKERS', 'sms,whatsapp,webhook').split(',').map((s) => s.trim()).filter(Boolean));
const workers: Worker[] = [];

if (enabled.has('sms')) {
  // One job = 100 messages; one job per second across all workers = the vendor's 100 SMS/s.
  workers.push(startChannelWorker(database.db, 'SMS', { vendorUrl: env('SMS_URL', 'http://localhost:4102'), limiter: { max: 1, duration: 1000 }, logger }));
}
if (enabled.has('whatsapp')) {
  workers.push(startChannelWorker(database.db, 'WHATSAPP', {
    vendorUrl: env('WHATSAPP_URL', 'http://localhost:4103'),
    limiter: { max: intEnv('WHATSAPP_BATCHES_PER_SEC', 10), duration: 1000 },
    concurrency: intEnv('WHATSAPP_CONCURRENCY', 4),
    logger,
  }));
}
if (enabled.has('webhook')) {
  workers.push(startWebhookWorker(database.db, { departmentUrl: env('DEPARTMENT_URL', 'http://localhost:4104') }));
}
logger.info({ workers: [...enabled] }, 'notification workers started');

onShutdown(async () => {
  await Promise.all(workers.map((w) => w.close()));
  await closeQueues();
  await database.pool.end();
}, logger);
