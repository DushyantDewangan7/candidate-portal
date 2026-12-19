import { fileURLToPath } from 'node:url';
import { portOf } from '@ph/contracts';
import {
  clock, closeQueues, createApp, createDb, createLogger, feedRouter, finishApp, invariantsRouter, migrateDb, onShutdown,
  setProducer, setTraceService, startEventConsumer, startHttp, startOutboxRelay, intEnv,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi, withRawCallbackBody } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';
import { gatewayFromEnv } from './gateways';

/** API + outbox relay + event consumer. Reconcile, refunds and the sweep run in worker.ts. */
const SERVICE = 'payments' as const;
setProducer(SERVICE);
setTraceService(SERVICE);
const logger = createLogger(SERVICE);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();

const app = createApp(SERVICE, logger);
app.use(feedRouter(database.db, SERVICE));
app.use(invariantsRouter(() => checkInvariants(database.db)));
app.use(buildApi(database.db, gatewayFromEnv()));
finishApp(app, logger);

const server = await startHttp(withRawCallbackBody(app), intEnv('PORT', portOf[SERVICE]), logger);
const stopRelay = startOutboxRelay({ db: database.db, producer: SERVICE, logger });
const consumer = startEventConsumer({ db: database.db, service: SERVICE, handlers, logger });

onShutdown(async () => {
  server.close();
  await consumer.close();
  await stopRelay();
  await closeQueues();
  await database.pool.end();
}, logger);
