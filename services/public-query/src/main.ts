import { fileURLToPath } from 'node:url';
import { portOf } from '@ph/contracts';
import {
  clock, createApp, createDb, createLogger, finishApp, invariantsRouter, migrateDb, onShutdown, setProducer,
  setTraceService, startEventConsumer, startHttp, intEnv,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';

/**
 * public-query: the read side. It consumes admit-card and result events into its own tables and
 * answers public and candidate lookups from them and Redis. It produces no events (so no outbox
 * relay) and never calls another service at request time.
 */
const SERVICE = 'public-query' as const;
setProducer(SERVICE);
setTraceService(SERVICE);
const logger = createLogger(SERVICE);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();

const app = createApp(SERVICE, logger);
// Behind nginx every request comes from the proxy: trust X-Forwarded-For from private networks
// only, so the per-IP rate limit sees the real client and cannot be bypassed from outside.
app.set('trust proxy', process.env.TRUST_PROXY ?? 'loopback, linklocal, uniquelocal');
app.use(invariantsRouter(() => checkInvariants(database.db)));
app.use(buildApi(database.db));
finishApp(app, logger);

const server = await startHttp(app, intEnv('PORT', portOf[SERVICE]), logger);
const consumer = startEventConsumer({ db: database.db, service: SERVICE, handlers, logger });

onShutdown(async () => {
  server.close();
  await consumer.close();
  await database.pool.end();
}, logger);
