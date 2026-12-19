import { fileURLToPath } from 'node:url';
import { buckets, portOf } from '@ph/contracts';
import {
  clock, createApp, createDb, createLogger, feedRouter, finishApp, invariantsRouter, migrateDb, newTraceId, onShutdown,
  runWithTrace, s3, setProducer, setTraceService, startEventConsumer, startHttp, startOutboxRelay, intEnv,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';
import { tickPublication } from './publication';
import { sweepChunks } from './saga';

const SERVICE = 'scoring' as const;
setProducer(SERVICE);
setTraceService(SERVICE);
const logger = createLogger(SERVICE);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();
await s3.ensureBuckets([buckets.results]);

const app = createApp(SERVICE, logger);
app.use(feedRouter(database.db, SERVICE));
app.use(invariantsRouter(() => checkInvariants(database.db)));
app.use(buildApi(database.db));
finishApp(app, logger);

const server = await startHttp(app, intEnv('PORT', portOf[SERVICE]), logger);
const stopRelay = startOutboxRelay({ db: database.db, producer: SERVICE, logger });
const consumer = startEventConsumer({ db: database.db, service: SERVICE, handlers, logger });

/** Runs `fn` every `ms`, never overlapping itself, each run in its own trace. */
function every(ms: number, name: string, fn: () => Promise<unknown>): NodeJS.Timeout {
  let busy = false;
  const t = setInterval(() => {
    if (busy) return;
    busy = true;
    runWithTrace(newTraceId(), fn)
      .catch((err) => logger.warn({ err: (err as Error).message }, `${name} failed`))
      .finally(() => {
        busy = false;
      });
  }, ms);
  t.unref();
  return t;
}

// Publication scheduler (C8): armed revisions are re-checked every second until their minute.
const scheduler = every(1000, 'publication scheduler', () => tickPublication(database.db));
// Saga sweeper: re-enqueue chunks whose job was lost; stall runs whose chunk died on its last attempt.
const sweeper = every(10_000, 'rescoring sweeper', () => sweepChunks(database.db));

onShutdown(async () => {
  clearInterval(scheduler);
  clearInterval(sweeper);
  server.close();
  await consumer.close();
  await stopRelay();
  await database.pool.end();
}, logger);
