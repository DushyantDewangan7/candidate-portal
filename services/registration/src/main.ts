import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { portOf } from '@ph/contracts';
import {
  clock, createApp, createDb, createLogger, feedRouter, finishApp, invariantsRouter, migrateDb, onShutdown,
  s3, setProducer, setTraceService, startEventConsumer, startHttp, startOutboxRelay, intEnv,
} from '@ph/platform';
import * as schema from './schema';
import { buildApi } from './api';
import { handlers } from './handlers';
import { checkInvariants } from './invariants';
import { hashPassword } from './passwords';
import { DEMO_PASSWORD, staffUsers } from './staff';

const SERVICE = 'registration' as const;
setProducer(SERVICE);
setTraceService(SERVICE);
const logger = createLogger(SERVICE);

const database = createDb(SERVICE, schema);
await migrateDb(database, SERVICE, fileURLToPath(new URL('../drizzle', import.meta.url)));
clock.start();
await s3.ensureBuckets();
await ensureStaff();

const app = createApp(SERVICE, logger);
app.use(feedRouter(database.db, SERVICE));
app.use(invariantsRouter(() => checkInvariants(database.db)));
app.use(buildApi(database.db));
finishApp(app, logger);

const server = await startHttp(app, intEnv('PORT', portOf[SERVICE]), logger);
const stopRelay = startOutboxRelay({ db: database.db, producer: SERVICE, logger });
const consumer = startEventConsumer({ db: database.db, service: SERVICE, handlers, logger });

onShutdown(async () => {
  server.close();
  await consumer.close();
  await stopRelay();
  await database.pool.end();
}, logger);

/** Demo staff logins, created once. */
async function ensureStaff() {
  const hash = hashPassword(DEMO_PASSWORD, 'staff-salt');
  for (const s of staffUsers) {
    const found = await database.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.username, s.username));
    if (found.length) continue;
    await database.db
      .insert(schema.users)
      .values({ id: `staff-${s.username}`, username: s.username, passwordHash: hash, role: s.role, departmentId: s.departmentId ?? null, hubId: s.hubId ?? null, createdAt: clock.nowIso() })
      .onConflictDoNothing();
  }
}
