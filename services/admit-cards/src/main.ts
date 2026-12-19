import { fileURLToPath } from 'node:url';
import { portOf } from '@ph/contracts';
import {
  clock, createApp, createDb, createLogger, feedRouter, finishApp, intEnv, invariantsRouter, migrateDb, onShutdown,
  runWithTrace, newTraceId, s3, setProducer, setTraceService, startEventConsumer, startHttp, startOutboxRelay,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';
import { sweep } from './runs';

const SERVICE = 'admit-cards' as const;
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

/** Re-enqueues lost chunk jobs and reissues; see runs.ts sweep(). */
let sweeping = false;
const sweeper = setInterval(() => {
  if (sweeping) return;
  sweeping = true;
  void runWithTrace(newTraceId(), async () => {
    try {
      const r = await sweep(database.db);
      if (r.chunksAdded || r.runsFinished || r.reissuesAdded) logger.info(r, 'sweeper re-enqueued work');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'sweep failed; next round in 30 s');
    } finally {
      sweeping = false;
    }
  });
}, intEnv('ADMIT_CARD_SWEEP_MS', 30_000));
sweeper.unref();

onShutdown(async () => {
  clearInterval(sweeper);
  server.close();
  await consumer.close();
  await stopRelay();
  await database.pool.end();
}, logger);
