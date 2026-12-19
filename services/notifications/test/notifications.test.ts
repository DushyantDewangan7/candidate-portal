import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import type { Express } from 'express';
import { queues } from '@ph/contracts';
import {
  applyEvent, clock, closeQueues, closeRedis, createApp, createLogger, departmentSecret, faults, finishApp, getRedis, queue, signToken,
  signWebhook, sleep, verifyWebhook,
} from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi } from '../src/api';
import { handlers } from '../src/handlers';
import { checkInvariants } from '../src/invariants';
import { dispatchOnce, scheduleDeptOnce, sweepOnce, type ChannelJob, type FirstChannelPolicy } from '../src/loops';
import { deliverDept, processChannelBatch, startChannelWorker } from '../src/senders';
import { buildSmsSim } from '../../../simulators/sms/src/app';
import { buildWhatsappSim } from '../../../simulators/whatsapp/src/app';
import { buildDepartmentSim } from '../../../simulators/department/src/app';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let app: Express;
let sms: ReturnType<typeof buildSmsSim>;
let wa: ReturnType<typeof buildWhatsappSim>;
let dept: ReturnType<typeof buildDepartmentSim>;
let smsUrl = '';
let waUrl = '';
let deptUrl = '';
const servers: Server[] = [];
const logger = createLogger('notifications-test');

const listen = (a: Express) =>
  new Promise<string>((resolve) => {
    const server = a.listen(0, () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    servers.push(server);
  });

const cid = (i: number) => `C${String(i).padStart(7, '0')}`;
const contact = (i: number, hasWhatsapp: boolean) => ({
  candidateId: cid(i), name: 'Test Candidate', dob: '1999-01-01', phone: String(9_800_000_000 + i), hasWhatsapp,
  submittedAt: '2026-10-01T00:00:00.000Z', districtPrefs: ['DT01', 'DT02', 'DT03'], deptPrefs: ['DEP01'],
  needsGroundFloor: false, needsScribe: false, photoKey: 'seed/placeholder.svg', photoVersion: 1, feeMode: 'PAID',
});
const staged = (revisionNo: number, visibleFrom: string) =>
  fakeEvent('ResultRevisionStaged', {
    revisionNo, visibleFrom, reason: revisionNo === 1 ? 'first publication' : 'normalisation corrected', normalisationVersion: revisionNo,
    keyVersions: { S1: 1 }, meritHash: `h${revisionNo}`, resultsObjectKey: `results/rev-${revisionNo}.jsonl`, count: 0,
  }, { producer: 'scoring', aggregateId: `revision:${revisionNo}` });
const disarmed = (revisionNo: number) => fakeEvent('ResultRevisionDisarmed', { revisionNo, reason: 'publication precondition failed' }, { producer: 'scoring' });
const selection = (revisionNo: number, departmentId: string, changes: { candidateId: string; from: string | null; to: string | null }[]) =>
  fakeEvent('SelectionChanged', { revisionNo, departmentId, changes }, { producer: 'scoring' });
const apply = (e: ReturnType<typeof fakeEvent>) => applyEvent(t.db, (handlers as any)[e.type], e);

async function addContacts(n: number, hasWhatsapp: (i: number) => boolean) {
  for (let i = 1; i <= n; i += 10) {
    await Promise.all(
      Array.from({ length: Math.min(10, n - i + 1) }, (_, k) => apply(fakeEvent('ApplicationConfirmed', contact(i + k, hasWhatsapp(i + k))))),
    );
  }
}

const count = async (q: ReturnType<typeof sql>) => Number(((await t.db.execute(q)) as any).rows[0].n);
const intentsIn = (status: string) => count(sql`select count(*) as n from intents where status = ${status}`);

/**
 * One dispatcher tick with its jobs run straight through the batch processor (no queue). Like the
 * worker, a job the vendor pushed back on waits Retry-After and runs again.
 */
async function dispatchAndSend(firstChannel: FirstChannelPolicy = 'auto') {
  const jobs: { channel: schema.Channel; job: ChannelJob }[] = [];
  const r = await dispatchOnce(t.db, { firstChannel, enqueue: async (channel, list) => void list.forEach((job) => jobs.push({ channel, job })) });
  for (const { channel, job } of jobs) {
    for (;;) {
      const res = await processChannelBatch(t.db, channel, job.attemptIds, { vendorUrl: channel === 'SMS' ? smsUrl : waUrl });
      if (res.retryAfterMs === 0) break;
      await sleep(res.retryAfterMs);
    }
  }
  return { ...r, jobs };
}

async function deliverDueDepartments() {
  const jobs = await scheduleDeptOnce(t.db, { enqueue: async () => {} });
  for (const j of jobs) await deliverDept(t.db, j, { departmentUrl: deptUrl });
  return jobs;
}

/** Earliest retry among each department's head (lowest pending seq). */
async function nextDeptDue(): Promise<string> {
  const r = await t.db.execute(sql`
    select min(next_attempt_at) as n from (
      select distinct on (department_id) next_attempt_at from dept_deliveries where status = 'PENDING' order by department_id, seq) h`);
  return new Date((r as any).rows[0].n).toISOString();
}

/** Alerts raised so far (ops' list in Redis); `clear` empties it first. */
async function getRedisAlerts(clear = false): Promise<any[]> {
  if (clear) await getRedis().del('ph:alerts');
  return (await getRedis().lrange('ph:alerts', 0, -1)).map((s) => JSON.parse(s));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number) {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await sleep(100);
  }
}

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'notifications', schema, redisDb: 8,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  app = createApp('notifications', logger);
  app.use(buildApi(t.db));
  finishApp(app, logger);
  const apiUrl = await listen(app);
  sms = buildSmsSim({ notificationsUrl: apiUrl, logger });
  wa = buildWhatsappSim({ notificationsUrl: apiUrl, logger });
  dept = buildDepartmentSim({ logger });
  smsUrl = await listen(sms.app);
  waUrl = await listen(wa.app);
  deptUrl = await listen(dept.app as unknown as Express);
});

beforeEach(async () => {
  // Receipts still in flight from the previous test land before the tables are emptied.
  await sms.idle();
  await wa.idle();
  await t.reset();
  for (const c of ['sms', 'whatsapp', 'department']) await faults.clear(c);
  await faults.set('whatsapp', { receiptDelayMs: 20 });
  sms.reset();
  wa.reset();
  dept.reset();
});

afterAll(async () => {
  await sms.idle().catch(() => {});
  await wa.idle().catch(() => {});
  for (const s of servers) s.close();
  await closeQueues();
  await clock.reset();
  await t.pool.end();
  await closeRedis();
});

describe('notifications', () => {
  it('2% dropped SMS reach candidates via WhatsApp, no channel twice', async () => {
    const N = 500;
    await addContacts(N, () => true);
    await faults.set('sms', { dropRate: 0.02, seed: 7 });
    await apply(staged(1, clock.nowIso()));

    // Scenario 13 policy: SMS first for everyone, WhatsApp as the fallback.
    const first = await dispatchAndSend('sms');
    expect(first.released).toBe(N);
    expect(first.jobs).toHaveLength(5);
    expect(first.jobs.every((j) => j.channel === 'SMS' && j.job.attemptIds.length === 100)).toBe(true);
    await sms.idle();
    const dropped = sms.stats().dropped;
    expect(dropped).toBeGreaterThan(0);
    expect(await intentsIn('DELIVERED')).toBe(N - dropped);

    // No receipt yet is not a failure before 10 minutes.
    expect((await sweepOnce(t.db)).timedOut).toBe(0);
    await clock.advance(11 * 60_000);
    await clock.sync();
    expect(await sweepOnce(t.db)).toMatchObject({ timedOut: dropped, queued: dropped, exhausted: 0 });

    const second = await dispatchAndSend('sms');
    expect(second).toMatchObject({ released: 0, enqueued: dropped });
    expect(second.jobs.every((j) => j.channel === 'WHATSAPP')).toBe(true);
    await wa.idle();

    expect(await intentsIn('DELIVERED')).toBe(N);
    expect(sms.stats()).toMatchObject({ accepted: N, recipientsMessagedTwice: 0, refsSentTwice: 0 });
    expect(wa.stats()).toMatchObject({ accepted: dropped, recipientsMessagedTwice: 0 });
    // WhatsApp went to exactly the candidates whose SMS was lost.
    const lost = sms.state.messages.filter((m) => m.fate === 'DROPPED').map((m) => m.to).sort();
    expect(wa.state.messages.map((m) => m.to).sort()).toEqual(lost);

    // Later ticks, and the same SMS job delivered again, send nothing more.
    await clock.advance(31 * 60_000);
    await clock.sync();
    expect((await sweepOnce(t.db)).timedOut).toBe(0);
    expect((await dispatchAndSend('sms')).jobs).toHaveLength(0);
    expect(await processChannelBatch(t.db, 'SMS', first.jobs[0].job.attemptIds, { vendorUrl: smsUrl })).toMatchObject({ claimed: 0 });
    expect(sms.stats().accepted).toBe(N);

    // Results are behind login: the text carries no marks or ranks.
    expect(sms.state.messages[0].text).not.toMatch(/marks?\b|score|rank|\d+\.\d+/i);
    const inv = await checkInvariants(t.db);
    expect(inv.filter((i) => !i.ok)).toEqual([]);

    const ops = `Bearer ${signToken({ sub: 'ops', role: 'ops' })}`;
    const stats = await request(app).get('/notifications/stats').set('authorization', ops).expect(200);
    expect(stats.body.attempts).toEqual(expect.arrayContaining([
      { channel: 'SMS', status: 'TIMED_OUT', count: dropped },
      { channel: 'WHATSAPP', status: 'DELIVERED', count: dropped },
    ]));
  });

  it('result messages are held until the minute', async () => {
    await addContacts(3, (i) => i !== 3); // C1, C2 on WhatsApp; C3 SMS only
    await clock.freeze();
    await clock.set('2027-01-05T04:20:00.000Z');
    const minute = '2027-01-05T04:30:00.000Z';
    await apply(staged(1, minute));
    await apply(selection(1, 'DEP01', [{ candidateId: cid(2), from: null, to: 'DEP01' }]));
    const deptToken = `Bearer ${signToken({ sub: 'u-dep01', role: 'department', departmentId: 'DEP01' })}`;

    for (const at of ['2027-01-05T04:20:00.000Z', '2027-01-05T04:29:59.000Z']) {
      await clock.set(at);
      expect(await dispatchAndSend()).toMatchObject({ released: 0, enqueued: 0 });
      expect(await scheduleDeptOnce(t.db, { enqueue: async () => {} })).toHaveLength(0);
      const feed = await request(app).get('/departments/me/events?after=0').set('authorization', deptToken).expect(200);
      expect(feed.body.events).toHaveLength(0);
    }

    await clock.set(minute);
    const live = await dispatchAndSend();
    expect(live.released).toBe(3);
    expect(live.jobs.map((j) => j.channel).sort()).toEqual(['SMS', 'WHATSAPP']); // C1: WhatsApp first; C3 has no WhatsApp
    // One message per candidate for the revision: C2's selection message replaces its result message.
    const rows = ((await t.db.execute(sql`select candidate_id, kind, status from intents order by candidate_id, kind`)) as any).rows;
    expect(rows).toEqual([
      { candidate_id: cid(1), kind: 'RESULT', status: 'SENDING' },
      { candidate_id: cid(2), kind: 'RESULT', status: 'CANCELLED' },
      { candidate_id: cid(2), kind: 'SELECTION', status: 'SENDING' },
      { candidate_id: cid(3), kind: 'RESULT', status: 'SENDING' },
    ]);
    expect(wa.state.messages.find((m) => m.to === contact(2, true).phone)?.text).toMatch(/selection status changed/);
    expect(await scheduleDeptOnce(t.db, { enqueue: async () => {} })).toHaveLength(1);
    const feed = await request(app).get('/departments/me/events?after=0').set('authorization', deptToken).expect(200);
    expect(feed.body.events.map((e: any) => e.seq)).toEqual([1]);

    const me = await request(app).get('/notifications/me').set('authorization', `Bearer ${signToken({ sub: 'u3', role: 'candidate', candidateId: cid(3) })}`).expect(200);
    expect(me.body.intents).toEqual([expect.objectContaining({ kind: 'RESULT', status: 'SENDING', attempts: [expect.objectContaining({ channel: 'SMS', status: 'SENT' })] })]);
  });

  it('disarmed revision sends nothing', async () => {
    await addContacts(5, (i) => i % 2 === 0);
    await clock.freeze();
    await clock.set('2027-01-05T04:20:00.000Z');
    await apply(staged(1, '2027-01-05T04:25:00.000Z'));
    await apply(selection(1, 'DEP01', [{ candidateId: cid(1), from: null, to: 'DEP01' }]));
    expect(await intentsIn('PENDING')).toBe(5);
    await apply(disarmed(1));
    await clock.set('2027-01-05T04:26:00.000Z');

    const r = await dispatchAndSend();
    expect(r).toMatchObject({ released: 0, enqueued: 0 });
    expect(await count(sql`select count(*) as n from intents where status <> 'CANCELLED'`)).toBe(0);
    expect(sms.stats().accepted + wa.stats().accepted).toBe(0);

    // The department's seq 1 is used up, so it receives a void notice with no changes (no gap later).
    const jobs = await deliverDueDepartments();
    expect(jobs).toHaveLength(1);
    expect(dept.summary('DEP01').deliveries).toEqual([expect.objectContaining({ seq: 1, revisionNo: 1, changes: 0, voided: true })]);

    // Out of order: Disarmed before Staged still sends nothing.
    await apply(disarmed(2));
    await apply(staged(2, '2027-01-05T04:27:00.000Z'));
    await clock.set('2027-01-05T04:28:00.000Z');
    expect(await count(sql`select count(*) as n from intents where revision_no = 2`)).toBe(0);
    expect((await dispatchAndSend()).released).toBe(0);
  });

  it('department down for a day receives every change in order', async () => {
    await clock.freeze();
    await clock.set('2027-01-10T04:30:00.000Z');
    const change = (n: number) => [{ candidateId: cid(n), from: n % 2 ? 'DEP01' : null, to: n % 2 ? null : 'DEP01' }];
    for (const rev of [1, 2, 3]) {
      await apply(staged(rev, clock.nowIso()));
      await apply(selection(rev, 'DEP01', change(rev)));
      if (rev < 3) await apply(selection(rev, 'DEP02', change(rev + 10)));
    }
    await faults.set('department', { down: true });

    const start = clock.now().getTime();
    let tries = 0;
    while (clock.now().getTime() - start < 24 * 3600_000) {
      const jobs = await deliverDueDepartments();
      // Strict order: while seq 1 is pending, nothing later is ever tried.
      expect(jobs.every((j) => j.seq === 1)).toBe(true);
      tries += jobs.length;
      await clock.set(await nextDeptDue());
    }
    expect(dept.stats).toMatchObject({ accepted: 0, rejectedDown: tries });
    const log = await request(app).get('/departments/DEP01/deliveries').set('authorization', `Bearer ${signToken({ sub: 'ops', role: 'ops' })}`).expect(200);
    const [head, ...rest] = log.body.deliveries;
    expect(head.attempts).toBeGreaterThanOrEqual(28); // 1, 2, 4 … 32 min, then hourly for a day
    expect(new Date(head.nextAttemptAt).getTime() - clock.now().getTime()).toBeLessThanOrEqual(3_600_000);
    expect(rest.every((d: any) => d.attempts === 0)).toBe(true);

    // While pushes fail, the department catches up from the signed pull feed.
    const feed = await request(app).get('/departments/me/events?after=0')
      .set('authorization', `Bearer ${signToken({ sub: 'u-dep01', role: 'department', departmentId: 'DEP01' })}`).expect(200);
    expect(feed.body.events.map((e: any) => e.seq)).toEqual([1, 2, 3]);
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    expect(feed.body.events.every((e: any) => verifyWebhook(departmentSecret('DEP01'), e.body, e.signature, 300, nowSec))).toBe(true);

    await faults.set('department', { down: false });
    await clock.set(await nextDeptDue());
    for (let i = 0; i < 10 && (await deliverDueDepartments()).length > 0; i++);

    expect(dept.summary('DEP01')).toMatchObject({ seqs: [1, 2, 3], arrival: [1, 2, 3], gaps: [], duplicates: [], outOfOrder: 0 });
    expect(dept.summary('DEP02')).toMatchObject({ seqs: [1, 2], arrival: [1, 2], gaps: [], duplicates: [], outOfOrder: 0 });
    const inv = await checkInvariants(t.db);
    expect(inv.find((i) => i.id === 'notifications.department-order')).toMatchObject({ ok: true });
  });

  it('bad signature rejected by department sim', async () => {
    const body = JSON.stringify({ departmentId: 'DEP05', seq: 1, revisionNo: 1, changes: [], sentAt: clock.nowIso() });
    const t0 = Math.floor(clock.now().getTime() / 1000);
    const post = (signature: string | undefined, raw = body) =>
      fetch(`${deptUrl}/hooks/DEP05`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'x-ph-signature': signature } : {}) }, body: raw });

    expect((await post(signWebhook(departmentSecret('DEP06'), body, t0))).status).toBe(401); // another department's secret
    expect((await post(signWebhook(departmentSecret('DEP05'), body, t0), body.replace('"seq":1', '"seq":2'))).status).toBe(401); // tampered body
    expect((await post(undefined)).status).toBe(401);
    expect((await post(`t=${t0},v1=${'0'.repeat(64)}`)).status).toBe(401);
    expect((await post(signWebhook(departmentSecret('DEP05'), body, t0 - 8 * 24 * 3600))).status).toBe(401); // stale replay
    expect(dept.summary('DEP05').seqs).toEqual([]);

    expect((await post(signWebhook(departmentSecret('DEP05'), body, t0))).status).toBe(200);
    expect(dept.summary('DEP05').seqs).toEqual([1]);
    expect(dept.stats.rejectedSignature).toBe(5);
  });

  it('late receipt still counts, FAILED falls back at once, unreachable is exhausted and alerted', async () => {
    await addContacts(3, (i) => i !== 2); // C1, C3 WhatsApp; C2 SMS only
    await faults.set('whatsapp', { dropRate: 1 });
    await faults.set('sms', { dropRate: 1 });
    await getRedisAlerts(true);
    await apply(staged(1, clock.nowIso()));
    await dispatchAndSend();
    const waMsg = (i: number) => wa.state.messages.find((m) => m.to === contact(i, true).phone)!;

    // A FAILED receipt falls back to SMS immediately, without waiting for the sweeper.
    await request(app).post('/dlr/whatsapp').send({ vendorMsgId: waMsg(3).msgId, status: 'FAILED', at: clock.nowIso() }).expect(200);
    expect(await count(sql`select count(*) as n from attempts a join intents i on i.id = a.intent_id where i.candidate_id = ${cid(3)} and a.channel = 'SMS' and a.status = 'QUEUED'`)).toBe(1);

    // C2 has no WhatsApp: its lost SMS leaves nothing to try. Exhausted, and ops are told.
    await clock.advance(11 * 60_000);
    await clock.sync();
    expect(await sweepOnce(t.db)).toMatchObject({ timedOut: 1, exhausted: 1 }); // C2's SMS; C3's SMS fallback is not sent yet
    const helpdesk = `Bearer ${signToken({ sub: 'hd', role: 'helpdesk' })}`;
    const c2 = await request(app).get(`/notifications/${cid(2)}`).set('authorization', helpdesk).expect(200);
    expect(c2.body.intents[0]).toMatchObject({ status: 'EXHAUSTED', attempts: [{ channel: 'SMS', status: 'TIMED_OUT' }] });
    expect((await getRedisAlerts()).some((a) => a.kind === 'notifications.exhausted' && a.count === 1)).toBe(true);

    // C1's WhatsApp times out at 30 min: SMS fallback queued. Then the WhatsApp receipt arrives late.
    await clock.advance(20 * 60_000);
    await clock.sync();
    await sweepOnce(t.db);
    await request(app).post('/dlr/whatsapp').send({ vendorMsgId: waMsg(1).msgId, status: 'DELIVERED', at: clock.nowIso() }).expect(200);
    await request(app).post('/dlr/whatsapp').send({ vendorMsgId: waMsg(1).msgId, status: 'DELIVERED', at: clock.nowIso() }).expect(200); // duplicate: no-op
    const c1 = await request(app).get(`/notifications/${cid(1)}`).set('authorization', helpdesk).expect(200);
    expect(c1.body.intents[0].status).toBe('DELIVERED');
    // The queued SMS fallback for C1 is skipped, not sent: the candidate was already reached.
    const smsBefore = sms.stats().accepted;
    await dispatchAndSend();
    expect(sms.stats().accepted - smsBefore).toBe(1); // only C3's fallback
    expect(await count(sql`select count(*) as n from attempts where status = 'SKIPPED'`)).toBe(1);
    await request(app).post('/dlr/sms').send({ vendorMsgId: 'sms_999', status: 'DELIVERED' }).expect(404);
  });

  it('reissued admit card notifies once; first issue sends nothing', async () => {
    await addContacts(1, () => true);
    // v1-shaped events, as the admit-cards service publishes today: upcast to v2 (reportingTime from the shift).
    const card = (version: number) => fakeEvent('AdmitCardIssued', {
      candidateId: cid(1), cardId: `K${version}`, version, pdfKey: `admit-cards/${cid(1)}/v${version}.pdf`, centreId: 'MYS-022',
      centreName: 'Govt PU College, Ottur', shiftId: 'S2', seatNo: 17, room: 'G-04', maskedName: 'T••• C••••', issuedAt: clock.nowIso(),
    }, { producer: 'admit-cards', aggregateVersion: version });
    await apply(card(1));
    expect(await count(sql`select count(*) as n from intents`)).toBe(0);
    const v2 = card(2);
    await apply(v2);
    await apply(v2); // redelivered
    expect((await dispatchAndSend()).released).toBe(1);
    await wa.idle();
    expect(wa.state.messages).toHaveLength(1);
    expect(wa.state.messages[0].text).toMatch(/reissued \(version 2\).*2026-12-12 13:00.*Ottur/);
    expect(await intentsIn('DELIVERED')).toBe(1);
  });

  it('sms vendor 429 makes the batch wait and retry, not drop', async () => {
    await addContacts(100, () => false);
    await faults.set('sms', { ratePerSec: 30 });
    await apply(staged(1, clock.nowIso()));
    expect(await dispatchOnce(t.db)).toMatchObject({ released: 100, enqueued: 100 });

    const worker = startChannelWorker(t.db, 'SMS', { vendorUrl: smsUrl, limiter: { max: 1, duration: 1000 }, logger });
    try {
      await waitFor(async () => (await count(sql`select count(*) as n from attempts where status = 'DELIVERED'`)) === 100, 30_000);
    } finally {
      await worker.close();
    }
    expect(sms.stats().rejected429).toBeGreaterThan(0);
    expect(sms.stats()).toMatchObject({ accepted: 100, recipients: 100, recipientsMessagedTwice: 0, refsSentTwice: 0 });
    expect(await queue(queues.notifySms).getFailedCount()).toBe(0);
    expect(await intentsIn('DELIVERED')).toBe(100);
  });
});
