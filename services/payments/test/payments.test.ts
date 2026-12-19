import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import fc from 'fast-check';
import { eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import type { JobType } from 'bullmq';
import { queues, type Role } from '@ph/contracts';
import { applyEvent, clock, closeQueues, closeRedis, createApp, createLogger, faults, finishApp, hmacHex, queue, signToken } from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi, withRawCallbackBody } from '../src/api';
import { handlers } from '../src/handlers';
import { gatewayClient, type GatewayClient, type GatewayConfig } from '../src/gateway';
import { processRefund, reconcileOrder } from '../src/core';
import { findDueWork, processJob, sweep } from '../src/jobs';
import { checkInvariants } from '../src/invariants';
import { createHmac } from 'node:crypto';
import { COMPONENT as SIM, createGatewaySimulator, type GatewaySimulator } from '../../../simulators/payment-gateway/src/simulator';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let root: Express;
let sim: GatewaySimulator;
let simServer: Server;
let payServer: Server;
/** The client reads this on every call, so a test can shorten the time-out. */
const cfg: GatewayConfig = { baseUrl: '', callbackUrl: '', timeoutMs: 2000 };
const gw = gatewayClient(cfg);
const SECRET = 'dev-only-pgw-secret';

const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const auth = (candidateId: string) => `Bearer ${signToken({ sub: `u-${candidateId}`, role: 'candidate', candidateId })}`;
const staff = (role: Role) => `Bearer ${signToken({ sub: `s-${role}`, role })}`;

async function newOrder(candidateId: string, purpose: 'EXAM_FEE' | 'OBJECTION' = 'EXAM_FEE', ref?: string) {
  const res = await request(root).post('/orders').set('authorization', auth(candidateId)).send({ purpose, ...(ref ? { ref } : {}) });
  expect([200, 201]).toContain(res.status);
  return res.body as typeof schema.feeOrders.$inferSelect;
}
const pay = (candidateId: string, orderId: string) => request(root).post(`/orders/${orderId}/pay`).set('authorization', auth(candidateId));

/** Delivers a correctly signed success callback, as the gateway would, over a real connection. */
async function deliverCallback(c: { attemptId: string; orderId: string; gatewayTxnId: string; amountPaise: number }) {
  const raw = JSON.stringify({ attemptId: c.attemptId, orderId: c.orderId, gatewayTxnId: c.gatewayTxnId, status: 'SUCCESS', amountPaise: c.amountPaise });
  const res = await fetch(cfg.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pgw-signature': hmacHex(SECRET, raw) }, body: raw });
  return { status: res.status, body: (await res.json()) as { outcome?: string } };
}

/** Plays the worker: takes the queued jobs and runs the processor on them, all at once. */
async function runQueued(states: JobType[] = ['waiting', 'delayed', 'prioritized']) {
  const q = queue(queues.paymentsReconcile);
  const results: unknown[] = [];
  for (let i = 0; i < 20; i++) {
    const jobs = await q.getJobs(states);
    if (!jobs.length) break;
    await Promise.all(jobs.map((j) => j.remove().catch(() => undefined)));
    results.push(...(await Promise.all(jobs.map((j) => processJob(t.db, gw, { name: j.name, data: j.data }).catch((e: Error) => ({ error: e.message }))))));
  }
  return results;
}

const n = async (s: ReturnType<typeof sql>) => Number(((await t.db.execute(s)) as any).rows[0].n);
const ledgerCount = (orderId: string, kind: string) => n(sql`select count(*) as n from ledger where order_id = ${orderId} and kind = ${kind}`);
const eventCount = (type: string, field: string, value: string) => n(sql`select count(*) as n from outbox where type = ${type} and payload->>${field} = ${value}`);
const netExamFee = (candidateId: string) =>
  n(sql`select coalesce(sum(case l.kind when 'CHARGE' then l.amount_paise when 'DUPLICATE_CAPTURE' then l.amount_paise
                                        when 'DUPLICATE_REFUND' then -l.amount_paise else 0 end), 0) as n
        from ledger l join fee_orders o on o.id = l.order_id where o.candidate_id = ${candidateId} and o.purpose = 'EXAM_FEE'`);
const orderRow = async (id: string) => (await t.db.select().from(schema.feeOrders).where(eq(schema.feeOrders.id, id)))[0];
const failedInvariants = async () => (await checkInvariants(t.db)).filter((r) => !r.ok);

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'payments', schema, redisDb: 3,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  sim = createGatewaySimulator({ secret: SECRET });
  simServer = createServer(sim.app);
  payServer = createServer();
  cfg.baseUrl = `http://127.0.0.1:${await listen(simServer)}`;
  cfg.callbackUrl = `http://127.0.0.1:${await listen(payServer)}/gateway/callback`;
  const logger = createLogger('payments-test');
  const app = createApp('payments', logger);
  app.use(buildApi(t.db, gw));
  finishApp(app, logger);
  root = withRawCallbackBody(app);
  payServer.on('request', root);
});
beforeEach(async () => {
  await sim.idle();
  await t.reset();
  await sim.reset();
  cfg.timeoutMs = 2000;
});
afterAll(async () => {
  await sim.idle();
  for (const s of [simServer, payServer]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  await closeQueues();
  await t.pool.end();
  await closeRedis();
});

describe('payments', () => {
  it('timeout then two callbacks (one 1 h late via clock) charges once', async () => {
    cfg.timeoutMs = 300;
    await faults.set(SIM, { timeoutFirst: true, timeoutDelayMs: 1500, duplicateCallback: true, holdLateCallback: true });
    const order = await newOrder('C1');

    const first = await pay('C1', order.id);
    expect(first.status).toBe(202);
    expect(first.body.order.status).toBe('PENDING'); // a time-out never fails the order

    // The applicant pays again: the status query finds the first charge, so no second one.
    const retry = await pay('C1', order.id);
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('PAID');

    await sim.idle(); // the on-time callback has landed
    await runQueued();

    // An hour later the held duplicate callback arrives: a logged no-op.
    await clock.advance(3600_000);
    const late = await sim.release();
    expect(late).toEqual([200]);
    await runQueued();
    expect(await sweep(t.db)).toEqual({ orders: 0, refunds: 0 });

    const again = await pay('C1', order.id);
    expect(again.status).toBe(200);
    expect(sim.captures()).toHaveLength(1);
    expect(sim.ledger(order.id).orders[order.id].netPaise).toBe(50_000);
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
    expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(1);
    expect(await n(sql`select count(*) as n from gateway_txns`)).toBe(1);
    expect(await netExamFee('C1')).toBe(50_000);
    expect(await failedInvariants()).toEqual([]);
  });

  it('concurrent duplicate callbacks charge once', async () => {
    // No callbacks from the gateway itself, and its first status answer lags, so the test's own
    // concurrent deliveries are what settle the order.
    await faults.set(SIM, { dropCallback: true, statusDisagrees: 1 });
    const order = await newOrder('C2');
    expect((await pay('C2', order.id)).status).toBe(202);
    const [cap] = sim.captures();

    const deliveries = await Promise.all(Array.from({ length: 8 }, () => deliverCallback(cap)));
    expect(deliveries.map((d) => d.status)).toEqual(Array(8).fill(200));
    expect(deliveries.filter((d) => d.body.outcome === 'stored')).toHaveLength(1);

    // Several workers reconcile the same order at the same moment.
    await Promise.all([runQueued(), runQueued(), reconcileOrder(t.db, gw, order.id), reconcileOrder(t.db, gw, order.id), reconcileOrder(t.db, gw, order.id)]);

    expect((await orderRow(order.id)).status).toBe('PAID');
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
    expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(1);
    expect(await n(sql`select count(*) as n from gateway_txns`)).toBe(1);
    expect(await failedInvariants()).toEqual([]);
  });

  it('status query confirms when callback never comes', async () => {
    cfg.timeoutMs = 300;
    await faults.set(SIM, { dropCallback: true, timeoutFirst: true, timeoutDelayMs: 1200 });
    const order = await newOrder('C3');
    expect((await pay('C3', order.id)).status).toBe(202);
    await queue(queues.paymentsReconcile).drain(true); // the follow-up job is lost too

    expect(await findDueWork(t.db)).toEqual({ orderIds: [], refundIds: [] }); // not two minutes old yet
    await clock.advance(3 * 60_000);
    expect((await findDueWork(t.db)).orderIds).toEqual([order.id]);
    expect(await sweep(t.db)).toEqual({ orders: 1, refunds: 0 });
    await runQueued();

    expect((await orderRow(order.id)).status).toBe('PAID');
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
    expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(1);
    const [txn] = await t.db.select().from(schema.gatewayTxns);
    expect(txn).toMatchObject({ source: 'status', status: 'CONFIRMED' });
    expect(await failedInvariants()).toEqual([]);
  });

  it('status disagrees then confirms on a later reconcile', async () => {
    await faults.set(SIM, { statusDisagrees: 2 });
    const order = await newOrder('C4');
    expect((await pay('C4', order.id)).status).toBe(202); // status #1: PENDING
    await sim.idle(); // the callback said SUCCESS
    const [reported] = await t.db.select().from(schema.gatewayTxns);
    expect(reported.status).toBe('REPORTED');

    await runQueued(['waiting']); // the callback's reconcile: status #2 still PENDING
    expect((await orderRow(order.id)).status).toBe('PENDING');
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(0);
    expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(0);
    const delayed = await queue(queues.paymentsReconcile).getJobs(['delayed']);
    expect(delayed.some((j) => j.name === 'reconcile' && j.data.orderId === order.id && j.data.round === 1)).toBe(true);

    await runQueued(['delayed']); // the back-off follow-up: status #3 SUCCESS
    expect((await orderRow(order.id)).status).toBe('PAID');
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
    expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(1);
    const [confirmed] = await t.db.select().from(schema.gatewayTxns);
    expect(confirmed.status).toBe('CONFIRMED');
    expect(await failedInvariants()).toEqual([]);
  });

  it('double capture is auto-refunded', async () => {
    await faults.set(SIM, { doubleCapture: true });
    const order = await newOrder('C5');
    expect((await pay('C5', order.id)).status).toBe(200);
    await sim.idle();
    expect(sim.captures()).toHaveLength(2);

    // Charged twice at the gateway, refund not yet paid out: the invariant check says so.
    expect((await failedInvariants()).map((r) => r.id)).toEqual(['payments.exam-fee-net-once']);

    await runQueued(); // callbacks (no-ops) and the refund job
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
    expect(await ledgerCount(order.id, 'DUPLICATE_CAPTURE')).toBe(1);
    expect(await ledgerCount(order.id, 'DUPLICATE_REFUND')).toBe(1);
    const [rf] = await t.db.select().from(schema.refunds);
    const [charge] = await t.db.select().from(schema.ledger).where(eq(schema.ledger.kind, 'CHARGE'));
    const extra = sim.captures().find((c) => c.gatewayTxnId !== charge.gatewayTxnId)!;
    expect(rf).toMatchObject({ kind: 'DUPLICATE', status: 'DONE', capturedTxnId: extra.gatewayTxnId, idempotencyKey: `dup:${extra.gatewayTxnId}` });

    const gwSide = sim.ledger(order.id).orders[order.id];
    expect(gwSide.charges).toHaveLength(2);
    expect(gwSide.refunds).toHaveLength(1);
    expect(gwSide.netPaise).toBe(50_000);
    expect(await netExamFee('C5')).toBe(50_000);
    expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(1);

    expect(await processRefund(t.db, gw, rf.id)).toBe('already'); // a redelivered refund job
    expect(sim.ledger(order.id).orders[order.id].refunds).toHaveLength(1);

    const summary = await request(root).get('/ledger/summary').set('authorization', staff('finance'));
    expect(summary.status).toBe(200);
    expect(summary.body.byKind.CHARGE).toEqual({ count: 1, amountPaise: 50_000 });
    expect(summary.body.byKind.DUPLICATE_REFUND).toEqual({ count: 1, amountPaise: 50_000 });
    expect(summary.body.netPaise).toBe(50_000);
    expect(await failedInvariants()).toEqual([]);
  });

  it('upheld objection refunded exactly once under duplicate ObjectionsDecided', async () => {
    const o1 = await newOrder('C6', 'OBJECTION', 'OBJ-1');
    const o2 = await newOrder('C6', 'OBJECTION', 'OBJ-2');
    expect(o1.amountPaise).toBe(10_000);
    expect((await pay('C6', o1.id)).status).toBe(200);
    expect((await pay('C6', o2.id)).status).toBe(200);
    expect(await eventCount('ObjectionFeePaid', 'objectionId', 'OBJ-1')).toBe(1);

    const decisions = [
      { objectionId: 'OBJ-1', candidateId: 'C6', upheld: true },
      { objectionId: 'OBJ-2', candidateId: 'C6', upheld: false },
      { objectionId: 'OBJ-9', candidateId: 'C6', upheld: true }, // never paid: nothing to refund
    ];
    const e1 = fakeEvent('ObjectionsDecided', { decisions }, { producer: 'scoring' });
    const e2 = fakeEvent('ObjectionsDecided', { decisions }, { producer: 'scoring' }); // re-sent decision, new event id
    const outcomes = await Promise.all([
      applyEvent(t.db, handlers.ObjectionsDecided, e1),
      applyEvent(t.db, handlers.ObjectionsDecided, e1),
      applyEvent(t.db, handlers.ObjectionsDecided, e2),
    ]);
    expect(outcomes.filter((o) => o === 'duplicate')).toHaveLength(1);
    const pending = await t.db.select().from(schema.refunds);
    expect(pending).toHaveLength(1);
    const rf = pending[0];
    expect(rf).toMatchObject({ kind: 'OBJECTION', objectionId: 'OBJ-1', orderId: o1.id, amountPaise: 10_000, status: 'PENDING', idempotencyKey: 'refund:OBJ-1' });

    // A worker crashed after the gateway refunded but before recording it: the gateway already has the key.
    const early = await gw.refund({ orderId: rf.orderId, amountPaise: rf.amountPaise }, rf.idempotencyKey);
    // Redelivered jobs, two workers at once.
    await Promise.all([runQueued(), processRefund(t.db, gw, rf.id), processRefund(t.db, gw, rf.id)]);

    const [done] = await t.db.select().from(schema.refunds);
    expect(done).toMatchObject({ status: 'DONE', gatewayRefundId: early.refundId });
    expect(await ledgerCount(o1.id, 'OBJECTION_REFUND')).toBe(1);
    expect(await eventCount('RefundIssued', 'objectionId', 'OBJ-1')).toBe(1);
    const issued = (await t.drainEvents('RefundIssued'))[0];
    expect(issued.payload).toEqual({ objectionId: 'OBJ-1', candidateId: 'C6', refundId: early.refundId, amountPaise: 10_000 });
    expect(sim.ledger(o1.id).orders[o1.id]).toMatchObject({ refundedPaise: 10_000, netPaise: 0 });
    expect(sim.ledger(o2.id).orders[o2.id].refunds).toHaveLength(0);
    expect(await failedInvariants()).toEqual([]);
  });

  it("other candidate cannot pay someone else's order", async () => {
    const order = await newOrder('C7');
    const res = await pay('C8', order.id);
    expect(res.status).toBe(403);
    expect(sim.captures()).toHaveLength(0);
    expect((await orderRow(order.id)).status).toBe('CREATED');
    expect((await request(root).get('/orders/me').set('authorization', auth('C8'))).body.orders).toEqual([]);
    await request(root).get(`/orders/${order.id}`).set('authorization', auth('C8')).expect(403);
    await request(root).get('/orders?status=CREATED').set('authorization', auth('C7')).expect(403);
    const list = await request(root).get('/orders?status=CREATED').set('authorization', staff('finance'));
    expect(list.status).toBe(200);
    expect(list.body.orders.map((o: { id: string }) => o.id)).toEqual([order.id]);
  });

  it('a retry reuses the order, never creates a second one', async () => {
    const created = await Promise.all(Array.from({ length: 5 }, () => request(root).post('/orders').set('authorization', auth('C9')).send({ purpose: 'EXAM_FEE' })));
    expect(new Set(created.map((r) => r.body.id)).size).toBe(1);
    expect(created.filter((r) => r.status === 201)).toHaveLength(1);
    expect(created[0].body).toMatchObject({ purpose: 'EXAM_FEE', ref: '', amountPaise: 50_000, status: 'CREATED' });
    await request(root).post('/orders').set('authorization', auth('C9')).send({ purpose: 'OBJECTION' }).expect(400);
    // Two clicks on "pay" at once start one gateway charge.
    const order = created[0].body;
    const clicks = await Promise.all([pay('C9', order.id), pay('C9', order.id)]);
    // The second click finds the first attempt in flight: it waits (202) or sees it paid (200).
    for (const c of clicks) expect([200, 202]).toContain(c.status);
    expect(clicks.some((c) => c.status === 200)).toBe(true);
    expect(sim.captures()).toHaveLength(1);
    expect(await n(sql`select count(*) as n from attempts`)).toBe(1);
  });

  it('callback with a bad signature is rejected', async () => {
    await faults.set(SIM, { dropCallback: true });
    const order = await newOrder('C10');
    await pay('C10', order.id);
    const [cap] = sim.captures();
    const raw = JSON.stringify({ ...cap, status: 'SUCCESS' });
    const forged = await fetch(cfg.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pgw-signature': hmacHex('wrong', raw) }, body: raw });
    expect(forged.status).toBe(401);
    // Same bytes re-serialised differently: the signature is over the raw body, so it fails too.
    const spaced = JSON.stringify({ ...cap, status: 'SUCCESS' }, null, 1);
    const reformatted = await fetch(cfg.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pgw-signature': hmacHex(SECRET, raw) }, body: spaced });
    expect(reformatted.status).toBe(401);
    expect(await n(sql`select count(*) as n from gateway_txns where source = 'callback'`)).toBe(0);
  });

  it('seed-paid creates paid orders once', async () => {
    const ids = ['S1', 'S2', 'S3'];
    await request(root).post('/internal/seed-paid').set('authorization', auth('S1')).send({ candidateIds: ids }).expect(403);
    const first = await request(root).post('/internal/seed-paid').set('authorization', staff('ops')).send({ candidateIds: ids });
    expect(first.body).toEqual({ created: 3, existing: 0 });
    const second = await request(root).post('/internal/seed-paid').set('authorization', staff('ops')).send({ candidateIds: [...ids, 'S4'] });
    expect(second.body).toEqual({ created: 1, existing: 3 });
    expect(await n(sql`select count(*) as n from ledger where kind = 'CHARGE'`)).toBe(4);
    expect(await n(sql`select count(*) as n from outbox where type = 'FeePaid'`)).toBe(4);
    expect(await failedInvariants()).toEqual([]);
  });

  it('hosted checkout (Dodo test mode): one session per attempt, settled by the status query, charged once', async () => {
    // A gateway shaped like Dodo: charge only opens a page; money moves when the candidate pays there.
    const paidSessions = new Set<string>();
    let sessions = 0;
    const hosted: GatewayClient = {
      name: 'dodo',
      callbackUrl: '',
      async charge(r) {
        sessions++;
        return { attemptId: r.attemptId, status: 'PENDING', gatewayRef: `cks_${r.attemptId}`, checkoutUrl: `https://checkout.example/cks_${r.attemptId}` };
      },
      async status(_id, ref) {
        if (!ref) return { status: 'UNKNOWN', captures: [] };
        return paidSessions.has(ref)
          ? { status: 'SUCCESS', gatewayTxnId: `pay_${ref}`, captures: [{ gatewayTxnId: `pay_${ref}`, amountPaise: 50_000 }] }
          : { status: 'PENDING', captures: [] };
      },
      async refund() {
        throw new Error('no refund expected');
      },
    };
    const logger = createLogger('payments-hosted-test');
    const app = createApp('payments', logger);
    app.use(buildApi(t.db, hosted));
    finishApp(app, logger);
    const hostedRoot = withRawCallbackBody(app);
    const order = await newOrder('C77');
    const press = () => request(hostedRoot).post(`/orders/${order.id}/pay`).set('authorization', auth('C77'));
    const refresh = () => request(hostedRoot).post(`/orders/${order.id}/refresh`).set('authorization', auth('C77')).send({});

    const first = await press();
    expect(first.status).toBe(202);
    expect(first.body.status).toBe('CHECKOUT');
    // Pressing again while the page is open sends the candidate back to the same page.
    const second = await press();
    expect(second.body.checkoutUrl).toBe(first.body.checkoutUrl);
    expect(sessions).toBe(1);
    expect((await refresh()).body.status).toBe('PENDING');

    const [att] = await t.db.select().from(schema.attempts).where(eq(schema.attempts.orderId, order.id));
    paidSessions.add(att.gatewayRef!);
    expect((await refresh()).body.status).toBe('PAID');
    expect((await refresh()).body.status).toBe('PAID');
    expect((await press()).body.status).toBe('PAID');
    expect(sessions).toBe(1);
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
    expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(1);
    expect(await netExamFee('C77')).toBe(50_000);

    // The webhook is signed (Standard Webhooks) and only a hint: a forged one is refused, a real
    // one for an already-settled payment changes nothing.
    const key = Buffer.from('webhook-test-secret');
    process.env.DODO_WEBHOOK_SECRET = `whsec_${key.toString('base64')}`;
    try {
      const raw = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: `pay_${att.gatewayRef}`, total_amount: 50_000, metadata: { attemptId: att.id, orderId: order.id } } });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = `v1,${createHmac('sha256', key).update(`wh_1.${ts}.${raw}`).digest('base64')}`;
      const hook = (signature: string) =>
        request(hostedRoot).post('/gateway/dodo/webhook').set('content-type', 'application/json')
          .set('webhook-id', 'wh_1').set('webhook-timestamp', ts).set('webhook-signature', signature).send(raw);
      expect((await hook('v1,Zm9yZ2Vk')).status).toBe(401);
      const ok = await hook(sig);
      expect(ok.status).toBe(200);
      expect(ok.body.outcome).toBe('duplicate');
    } finally {
      delete process.env.DODO_WEBHOOK_SECRET;
    }
    expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
    expect(await failedInvariants()).toEqual([]);
  });

  it('property: random interleavings of callbacks, status queries, reconciles and pay retries charge once', async () => {
    type Cmd = 'callback' | 'dupCallback' | 'statusQuery' | 'reconcile' | 'payRetry';
    const cmd = fc.constantFrom<Cmd>('callback', 'dupCallback', 'statusQuery', 'reconcile', 'payRetry');
    let run = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          timeoutFirst: fc.boolean(),
          duplicateCallback: fc.boolean(),
          holdLateCallback: fc.boolean(),
          dropCallback: fc.boolean(),
          doubleCapture: fc.boolean(),
          statusDisagrees: fc.integer({ min: 0, max: 3 }),
        }),
        fc.array(fc.array(cmd, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 6 }),
        fc.nat(),
        async (fz, batches, pickSeed) => {
          await sim.idle();
          await t.reset();
          await sim.reset();
          cfg.timeoutMs = fz.timeoutFirst ? 250 : 2000;
          await faults.set(SIM, { ...fz, timeoutDelayMs: 600 });
          const candidateId = `P${++run}`;
          const order = await newOrder(candidateId);
          await pay(candidateId, order.id);

          let k = pickSeed;
          const anyCapture = () => {
            const caps = sim.captures();
            return caps.length ? caps[k++ % caps.length] : undefined;
          };
          const step = async (c: Cmd) => {
            const cap = anyCapture();
            if (c === 'callback' && cap) await deliverCallback(cap);
            if (c === 'dupCallback' && cap) await Promise.all([deliverCallback(cap), deliverCallback(cap)]);
            if (c === 'statusQuery') await reconcileOrder(t.db, gw, order.id).catch(() => undefined);
            if (c === 'reconcile') await runQueued();
            if (c === 'payRetry') await pay(candidateId, order.id);
          };
          for (const batch of batches) await Promise.all(batch.map(step));

          // Let it all settle: late callbacks an hour on, then sweeps and workers until nothing is open.
          await sim.idle();
          await clock.advance(3600_000);
          await sim.release();
          for (let i = 0; i < 8; i++) {
            await sweep(t.db);
            await runQueued();
            await reconcileOrder(t.db, gw, order.id).catch(() => undefined);
            const open = await n(sql`select (select count(*) from attempts where status = 'PENDING')
              + (select count(*) from refunds where status = 'PENDING') + (select count(*) from gateway_txns where status = 'REPORTED') as n`);
            if (open === 0 && (await orderRow(order.id)).status === 'PAID') break;
          }

          expect(await ledgerCount(order.id, 'CHARGE')).toBe(1);
          expect(await eventCount('FeePaid', 'orderId', order.id)).toBe(1);
          expect(await netExamFee(candidateId)).toBe(50_000);
          expect(sim.ledger(order.id).orders[order.id].netPaise).toBe(50_000);
          expect(await failedInvariants()).toEqual([]);
        },
      ),
      { numRuns: 50 },
    );
  }, 300_000);
});
