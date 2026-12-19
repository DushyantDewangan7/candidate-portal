import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import type { Express } from 'express';
import { applyEvent, closeRedis, createApp, createLogger, finishApp, signToken } from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi } from '../src/api';
import { handlers } from '../src/handlers';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let app: Express;

const PHOTO = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
const body = (over: Record<string, unknown> = {}) => ({
  name: 'Kavya Menon', dob: '1998-04-12', phone: '9800000421', hasWhatsapp: true,
  districtPrefs: ['DT17', 'DT05', 'DT01'], deptPrefs: ['DEP01'], needsGroundFloor: true, needsScribe: false,
  waiverEligible: false, photoBase64: PHOTO, photoContentType: 'image/svg+xml', ...over,
});
const tokenFor = (candidateId: string) => `Bearer ${signToken({ sub: `u-${candidateId}`, role: 'candidate', candidateId })}`;

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'registration', schema, redisDb: 2,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  const logger = createLogger('registration-test');
  app = createApp('registration', logger);
  app.use(buildApi(t.db));
  finishApp(app, logger);
});
beforeEach(() => t.reset());
afterAll(async () => {
  await t.pool.end();
  await closeRedis();
});

describe('registration', () => {
  it('waived application confirms immediately', async () => {
    const res = await request(app).post('/applications').set('authorization', tokenFor('A1')).send(body({ waiverEligible: true }));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('CONFIRMED');
    const events = await t.drainEvents('ApplicationConfirmed');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ candidateId: 'A1', feeMode: 'WAIVED', needsGroundFloor: true });
  });

  it('FeePaid twice confirms once (one ApplicationConfirmed in outbox)', async () => {
    await request(app).post('/applications').set('authorization', tokenFor('A2')).send(body()).expect(201);
    expect(await t.drainEvents('ApplicationConfirmed')).toHaveLength(0);
    const fee = { candidateId: 'A2', orderId: 'o1', amountPaise: 50_000, gatewayTxnId: 'g1' };
    // Two distinct FeePaid events (e.g. a gateway double capture) and one redelivery.
    const e1 = fakeEvent('FeePaid', fee);
    const e2 = fakeEvent('FeePaid', { ...fee, gatewayTxnId: 'g2' });
    await Promise.all([applyEvent(t.db, handlers.FeePaid, e1), applyEvent(t.db, handlers.FeePaid, e1), applyEvent(t.db, handlers.FeePaid, e2)]);
    const events = await t.drainEvents('ApplicationConfirmed');
    expect(events).toHaveLength(1);
    expect(events[0].payload.feeMode).toBe('PAID');
  });

  it('photo update after confirm emits PhotoUpdated v+1', async () => {
    await request(app).post('/applications').set('authorization', tokenFor('A3')).send(body({ waiverEligible: true })).expect(201);
    await t.drainEvents();
    const res = await request(app).put('/applications/me/photo').set('authorization', tokenFor('A3')).send({ photoBase64: PHOTO, photoContentType: 'image/svg+xml' });
    expect(res.status).toBe(200);
    expect(res.body.photoVersion).toBe(2);
    const events = await t.drainEvents('PhotoUpdated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ aggregateVersion: 2, payload: { candidateId: 'A3', photoVersion: 2, photoKey: 'A3/v2.svg' } });
  });

  it('a candidate cannot apply twice', async () => {
    await request(app).post('/applications').set('authorization', tokenFor('A4')).send(body()).expect(201);
    await request(app).post('/applications').set('authorization', tokenFor('A4')).send(body()).expect(409);
  });

  it('other candidate is forbidden from staff views', async () => {
    await request(app).post('/applications').set('authorization', tokenFor('A5')).send(body()).expect(201);
    await request(app).get('/applications/A5').set('authorization', tokenFor('A6')).expect(403);
    const res = await request(app).get('/applications/me').set('authorization', tokenFor('A6'));
    expect(res.status).toBe(404);
  });

  it('rejects repeated district preferences', async () => {
    const res = await request(app).post('/applications').set('authorization', tokenFor('A7')).send(body({ districtPrefs: ['DT01', 'DT01', 'DT02'] }));
    expect(res.status).toBe(400);
  });
});
