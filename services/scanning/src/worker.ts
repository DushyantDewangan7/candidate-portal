import { fileURLToPath } from 'node:url';
import { clock, closeQueues, createDb, createLogger, intEnv, migrateDb, onShutdown, s3, setProducer, setTraceService } from '@ph/platform';
import * as schema from './schema';
import { startScanWorker } from './scan-worker';

/** scan-worker process: reads sheets from `scan.read`. Scale by running more of these. */
const SERVICE = 'scanning' as const;
setProducer(SERVICE);
setTraceService('scan-worker');
const logger = createLogger('scan-worker');

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();
await s3.ensureBuckets();

const concurrency = intEnv('SCAN_CONCURRENCY', 4);
const worker = startScanWorker(database.db, { concurrency });
logger.info({ concurrency }, 'scan-worker started');

onShutdown(async () => {
  await worker.close();
  await closeQueues();
  await database.pool.end();
}, logger);
