import { fileURLToPath } from 'node:url';
import { portOf } from '@ph/contracts';
import {
  clock, createApp, createDb, createLogger, feedRouter, finishApp, invariantsRouter, migrateDb, onShutdown,
  setProducer, setTraceService, startEventConsumer, startHttp, startOutboxRelay, intEnv, closeQueues,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';

const SERVICE = 'exam-ops' as const;
setProducer(SERVICE);
setTraceService(SERVICE);
const logger = createLogger(SERVICE);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();

const app = createApp(SERVICE, logger);
app.use(feedRouter(database.db, SERVICE));
app.use(invariantsRouter(() => checkInvariants(database.db)));
app.use(buildApi(database.db));
finishApp(app, logger);

const server = await startHttp(app, intEnv('PORT', portOf[SERVICE]), logger);
// The relay also publishes what the allocation worker writes: it reads the same outbox.
const stopRelay = startOutboxRelay({ db: database.db, producer: SERVICE, logger });
const consumer = startEventConsumer({ db: database.db, service: SERVICE, handlers, logger });

onShutdown(async () => {
  server.close();
  await consumer.close();
  await stopRelay();
  await closeQueues();
  await database.pool.end();
}, logger);
