import { fileURLToPath } from 'node:url';
import { portOf } from '@ph/contracts';
import {
  clock, createApp, createDb, createLogger, env, faults, feedRouter, finishApp, intEnv, invariantsRouter, migrateDb, newTraceId,
  onShutdown, runWithTrace, setProducer, setTraceService, sleep, startEventConsumer, startHttp, startOutboxRelay, type Logger,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';
import { dispatchOnce, scheduleDeptOnce, sweepOnce, type FirstChannelPolicy } from './loops';

const SERVICE = 'notifications' as const;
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
const stopRelay = startOutboxRelay({ db: database.db, producer: SERVICE, logger });
const consumer = startEventConsumer({ db: database.db, service: SERVICE, handlers, logger });

/**
 * C1 policy: env NOTIFY_FIRST_CHANNEL (auto = WhatsApp first for WhatsApp users), overridable at
 * run time with the 'notifications' fault switch `firstChannel=sms` (scenario 13).
 */
async function firstChannel(): Promise<FirstChannelPolicy> {
  const f = await faults.get('notifications');
  const v = String(f.firstChannel ?? env('NOTIFY_FIRST_CHANNEL', 'auto'));
  return v === 'sms' ? 'sms' : 'auto';
}

/** Runs `fn` every `ms` until stopped; a failed tick is logged and retried next time. */
function every(name: string, ms: number, fn: () => Promise<unknown>, log: Logger): () => Promise<void> {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        await runWithTrace(newTraceId(), fn);
      } catch (err) {
        log.warn({ loop: name, err: (err as Error).message }, 'loop tick failed');
      }
      await sleep(ms);
    }
  })();
  return async () => {
    stopped = true;
    await loop;
  };
}

const stopLoops = [
  every('dispatcher', intEnv('DISPATCH_INTERVAL_MS', 1000), async () => dispatchOnce(database.db, { firstChannel: await firstChannel() }), logger),
  every('sweeper', intEnv('SWEEP_INTERVAL_MS', 5000), () => sweepOnce(database.db), logger),
  every('department-scheduler', intEnv('DEPT_SCHEDULE_INTERVAL_MS', 2000), () => scheduleDeptOnce(database.db), logger),
];

onShutdown(async () => {
  server.close();
  await Promise.all(stopLoops.map((s) => s()));
  await consumer.close();
  await stopRelay();
  await database.pool.end();
}, logger);
