import { fileURLToPath } from 'node:url';
import { portOf } from '@ph/contracts';
import {
  clock, createApp, createDb, createLogger, feedRouter, finishApp, intEnv, invariantsRouter, migrateDb, onShutdown,
  s3, setProducer, setTraceService, startEventConsumer, startHttp, startOutboxRelay,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';
import { sweepUploaded } from './queue';

const SERVICE = 'scanning' as const;
setProducer(SERVICE);
setTraceService(SERVICE);
const logger = createLogger(SERVICE);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();
await s3.ensureBuckets();

const app = createApp(SERVICE, logger);
app.use(feedRouter(database.db, SERVICE));
app.use(invariantsRouter(() => checkInvariants(database.db)));
app.use(buildApi(database.db));
finishApp(app, logger);

const server = await startHttp(app, intEnv('PORT', portOf[SERVICE]), logger);
const stopRelay = startOutboxRelay({ db: database.db, producer: SERVICE, logger });
const consumer = startEventConsumer({ db: database.db, service: SERVICE, handlers, logger });

/** Sheets still UPLOADED 30 s (clock) after storing get their scan job back. */
let sweeping = false;
const sweeper = setInterval(() => {
  if (sweeping) return;
  sweeping = true;
  sweepUploaded(database.db)
    .then((n) => n && logger.info({ requeued: n }, 'sweeper re-enqueued stuck sheets'))
    .catch((err) => logger.warn({ err: (err as Error).message }, 'sweeper failed'))
    .finally(() => (sweeping = false));
}, intEnv('SCAN_SWEEP_MS', 30_000));

onShutdown(async () => {
  clearInterval(sweeper);
  server.close();
  await consumer.close();
  await stopRelay();
  await database.pool.end();
}, logger);
