import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';
import { buckets, type EventEnvelope, type EventType, type ResultRow } from '@ph/contracts';
import { applyEvent, clock, closeRedis, createApp, createLogger, finishApp, getRedis, qrToken, s3, signToken } from '@ph/platform';
import { fakeEvent, setupServiceTest } from '@ph/platform/src/testing';
import * as schema from '../src/schema';
import { buildApi } from '../src/api';
import { handlers } from '../src/handlers';
import { invalidateRevisionCache } from '../src/core';
import { checkInvariants } from '../src/invariants';

let t: Awaited<ReturnType<typeof setupServiceTest>>;
let app: Express;
let limitedApp: Express;

const MINUTE = '2026-12-20T04:30:00.000Z';
const at = (iso: string, deltaMs: number) => new Date(new Date(iso).getTime() + deltaMs).toISOString();
const tokenFor = (candidateId: string) => `Bearer ${signToken({ sub: `u-${candidateId}`, role: 'candidate', candidateId })}`;
const staff = (role: 'helpdesk' | 'ops' | 'controller') => `Bearer ${signToken({ sub: `staff-${role}`, role })}`;

/** Moves the shared clock and freezes it there, as the ops console and runner do. */
async function setClock(iso: string) {
  await clock.freeze();
  await clock.set(iso);
  await clock.sync();
}

const row = (candidateId: string, over: Partial<ResultRow> = {}): ResultRow => ({
  candidateId, name: 'Kavya Menon', dob: '1998-04-12', shiftId: 'S1', sheetId: `sh-${candidateId}`,
  imageKey: `S1/${candidateId}.svg`, imageSha256: 'ab'.repeat(32), keyVersion: 2, normalisationVersion: 1,
  rawQ: 474, correct: 120, wrong: 6, blank: 24, dropped: 0, normalised: 121.03, rank: 1, selection: 'DEP01', ...over,
});

/** Uploads a results file like scoring does, then delivers ResultRevisionStaged. */
async function stage(revisionNo: number, visibleFrom: string, rows: ResultRow[], reason = 'Final results') {
  const key = `test/${randomUUID()}/rev-${revisionNo}.jsonl`;
  await s3.put(buckets.results, key, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'application/x-ndjson');
  const e = stagedEvent(revisionNo, visibleFrom, key, rows.length, reason);
  await applyEvent(t.db, handlers.ResultRevisionStaged, e);
  return e;
}
const stagedEvent = (revisionNo: number, visibleFrom: string, key: string, count: number, reason = 'Final results') =>
  fakeEvent('ResultRevisionStaged', {
    revisionNo, visibleFrom, reason, normalisationVersion: 1, keyVersions: { S1: 2 }, meritHash: 'f'.repeat(64), resultsObjectKey: key, count,
  }, { aggregateId: `revision:${revisionNo}`, aggregateVersion: revisionNo, producer: 'scoring' });

const card = (candidateId: string, version: number, over: Record<string, unknown> = {}) => ({
  candidateId, cardId: `card-${candidateId}-v${version}`, version, pdfKey: `${candidateId}/v${version}.pdf`, centreId: 'CT017',
  centreName: 'Govt PU College, Bhadragiri', shiftId: 'S1', seatNo: 41 + version, room: 'R2', maskedName: 'K•••• M••••',
  issuedAt: at(MINUTE, -10 * 86400_000 + version * 3600_000), ...over,
});
const issued = (c: ReturnType<typeof card>, extra: Partial<EventEnvelope> = {}) =>
  fakeEvent('AdmitCardIssued', c, { aggregateId: `card:${c.candidateId}`, aggregateVersion: c.version, producer: 'admit-cards', ...extra });
const revoked = (candidateId: string, version: number, reason: string, occurredAt = at(MINUTE, -5 * 86400_000)) =>
  fakeEvent('AdmitCardRevoked', { candidateId, cardId: `card-${candidateId}-v${version}`, version, reason }, {
    aggregateId: `card:${candidateId}`, aggregateVersion: version, producer: 'admit-cards', occurredAt,
  });

const lookup = (a: Express, rollNo: string, dob = '1998-04-12') => request(a).post('/results/lookup').send({ rollNo, dob });

beforeAll(async () => {
  t = await setupServiceTest({
    service: 'public-query', schema, redisDb: 9,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
  await s3.ensureBuckets([buckets.results]);
  const logger = createLogger('public-query-test');
  app = createApp('public-query', logger);
  app.use(buildApi(t.db, { ratePerMin: 10_000 }));
  finishApp(app, logger);
  limitedApp = createApp('public-query', logger);
  limitedApp.use(buildApi(t.db, { ratePerMin: 3 }));
  finishApp(limitedApp, logger);
});
beforeEach(async () => {
  await t.reset();
  invalidateRevisionCache();
});
afterAll(async () => {
  await clock.reset();
  await t.pool.end();
  await closeRedis();
});

describe('results publication', () => {
  it('not visible before the minute even when cached', async () => {
    await setClock(at(MINUTE, -60_000));
    await stage(1, MINUTE, [row('C0000001')]);

    // Someone looks it up one second after the minute: the row is now in the Redis cache.
    await setClock(at(MINUTE, 1000));
    const after = await lookup(app, 'C0000001');
    expect(after.status).toBe(200);
    expect(await getRedis().get('res:1:C0000001')).not.toBeNull();

    // The clock goes back to one second before the minute (warm Redis, warm in-process cache).
    await setClock(at(MINUTE, -1000));
    const before = await lookup(app, 'C0000001');
    expect(before.status).toBe(404);
    expect(before.body.error).toBe('not_published');
    expect(before.body).not.toHaveProperty('rank');
    const me = await request(app).get('/results/me').set('authorization', tokenFor('C0000001'));
    expect(me.status).toBe(404);
    expect((await request(app).get('/revisions')).body.revisions).toEqual([]);

    await setClock(at(MINUTE, 1000));
    const again = await lookup(app, 'C0000001');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ candidateId: 'C0000001', revisionNo: 1, raw: 118.5, normalised: 121.03, rank: 1, selection: 'DEP01' });
  });

  it('visible to all at the minute', async () => {
    await setClock(at(MINUTE, -3600_000));
    const ids = ['C0000001', 'C0000002', 'C0000003'];
    await stage(1, MINUTE, ids.map((id, i) => row(id, { rank: i + 1, normalised: 121.03 - i })));

    await setClock(at(MINUTE, -1));
    for (const id of ids) {
      const res = await lookup(app, id);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('not_published');
      expect(res.body.message).toContain(MINUTE); // an armed revision may say when
    }

    await setClock(MINUTE);
    const all = await Promise.all(ids.map((id) => lookup(app, id)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(all.map((r) => r.body.rank)).toEqual([1, 2, 3]);
    expect(all[0].body).toMatchObject({ maskedName: 'K•••• M••••', publishedAt: MINUTE, history: [{ revisionNo: 1, reason: 'Final results' }] });
    expect(all[0].body).not.toHaveProperty('dob');
    const me = await request(app).get('/results/me').set('authorization', tokenFor('C0000002'));
    expect(me.status).toBe(200);
    expect(me.body.rank).toBe(2);
    const revs = await request(app).get('/revisions');
    expect(revs.body.revisions).toMatchObject([{ revisionNo: 1, reason: 'Final results', publishedAt: MINUTE, count: 3 }]);
  });

  it('disarmed revision never becomes visible', async () => {
    await setClock(at(MINUTE, -30_000));
    await stage(1, MINUTE, [row('C0000001')]);
    expect((await lookup(app, 'C0000001')).status).toBe(404); // warms the in-process revision cache

    await applyEvent(t.db, handlers.ResultRevisionDisarmed, fakeEvent('ResultRevisionDisarmed', { revisionNo: 1, reason: 'Sheet SH-0042 back in review' }));
    await setClock(at(MINUTE, 3600_000));
    const res = await lookup(app, 'C0000001');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_published');
    expect(res.body.message).not.toMatch(/\d{4}-\d{2}-\d{2}/); // nothing armed: do not say when

    // Disarm delivered before the staging event (out of order): still hidden once loaded.
    await applyEvent(t.db, handlers.ResultRevisionDisarmed, fakeEvent('ResultRevisionDisarmed', { revisionNo: 2, reason: 'Precondition failed at the minute' }));
    await stage(2, at(MINUTE, 60_000), [row('C0000001')]);
    expect((await lookup(app, 'C0000001')).status).toBe(404);

    // Disarm that arrives after the minute: the revision is hidden from then on.
    await stage(3, at(MINUTE, 120_000), [row('C0000001', { rank: 7 })]);
    expect((await lookup(app, 'C0000001')).body.rank).toBe(7);
    await applyEvent(t.db, handlers.ResultRevisionDisarmed, fakeEvent('ResultRevisionDisarmed', { revisionNo: 3, reason: 'Late failure' }));
    expect((await lookup(app, 'C0000001')).status).toBe(404);
    expect((await request(app).get('/revisions')).body.revisions).toEqual([]);
  });

  it('correction shows the new revision with history and reasons', async () => {
    await setClock(at(MINUTE, -60_000));
    await stage(1, MINUTE, [row('C0000001', { rank: 4, normalised: 118.2 })]);
    await stage(2, at(MINUTE, 86400_000), [row('C0000001', { rank: 2, normalised: 119.4, selection: 'DEP07' })], 'Normalisation corrected (S2 mean)');

    await setClock(at(MINUTE, 1000));
    const first = await lookup(app, 'C0000001');
    expect(first.body).toMatchObject({ revisionNo: 1, rank: 4 });
    expect(first.body.history).toHaveLength(1);

    await setClock(at(MINUTE, 86400_000 + 1000));
    const second = await lookup(app, 'C0000001');
    expect(second.body).toMatchObject({ revisionNo: 2, rank: 2, normalised: 119.4, selection: 'DEP07' });
    expect(second.body.history).toMatchObject([
      { revisionNo: 1, reason: 'Final results', rank: 4, normalised: 118.2 },
      { revisionNo: 2, reason: 'Normalisation corrected (S2 mean)', rank: 2, normalised: 119.4 },
    ]);
  });

  it('lookups work with scoring down', async () => {
    const saved = { s: process.env.URL_SCORING, a: process.env.URL_ADMIT_CARDS };
    process.env.URL_SCORING = 'http://127.0.0.1:9'; // nothing listens there
    process.env.URL_ADMIT_CARDS = 'http://127.0.0.1:9';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network is down'));
    try {
      await setClock(at(MINUTE, -60_000));
      await stage(1, MINUTE, [row('C0000001')]);
      await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 1)));
      await setClock(at(MINUTE, 1000));
      expect((await lookup(app, 'C0000001')).status).toBe(200);
      expect((await request(app).get('/results/me').set('authorization', tokenFor('C0000001'))).status).toBe(200);
      expect((await request(app).get(`/verify/${qrToken('card-C0000001-v1')}`)).status).toBe(200);
      expect((await request(app).get('/cards/C0000001/status').set('authorization', tokenFor('C0000001'))).status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      process.env.URL_SCORING = saved.s;
      process.env.URL_ADMIT_CARDS = saved.a;
      if (saved.s === undefined) delete process.env.URL_SCORING;
      if (saved.a === undefined) delete process.env.URL_ADMIT_CARDS;
    }
  });

  it('wrong dob returns 404 not the result', async () => {
    await setClock(at(MINUTE, -60_000));
    await stage(1, MINUTE, [row('C0000001')]);
    await setClock(at(MINUTE, 1000));
    const wrong = await lookup(app, 'C0000001', '1998-04-13');
    expect(wrong.status).toBe(404);
    expect(wrong.body.error).toBe('not_found');
    expect(JSON.stringify(wrong.body)).not.toMatch(/rank|normalised|Kavya|K••••/);
    const unknown = await lookup(app, 'C0000999');
    expect(unknown.status).toBe(404);
    expect(unknown.body.message).toBe(wrong.body.message); // no hint whether the roll number exists
    expect((await lookup(app, 'C0000001')).status).toBe(200);
  });

  it('rate limit returns 429', async () => {
    for (let i = 0; i < 3; i++) expect((await lookup(limitedApp, 'C0000001')).status).not.toBe(429);
    const res = await lookup(limitedApp, 'C0000001');
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(res.body.error).toBe('rate_limited');
  });
});

describe('admit cards', () => {
  it('replaced card verifies as REPLACED', async () => {
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 1)));
    await applyEvent(t.db, handlers.AdmitCardRevoked, revoked('C0000001', 1, 'PHOTO_UPDATED', '2026-12-10T06:00:00.000Z'));
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 2)));

    const old = await request(app).get(`/verify/${qrToken('card-C0000001-v1')}`);
    expect(old.status).toBe(200);
    expect(old.body).toMatchObject({ status: 'REPLACED', rollNo: 'C0000001', version: 1, latestVersion: 2, replacedAt: '2026-12-10T06:00:00.000Z' });
    const cur = await request(app).get(`/verify/${qrToken('card-C0000001-v2')}`);
    expect(cur.body).toMatchObject({
      status: 'VALID', rollNo: 'C0000001', maskedName: 'K•••• M••••', centreId: 'CT017', shiftId: 'S1', date: '2026-12-12', start: '09:00',
      room: 'R2', seatNo: 43, version: 2, latestVersion: 2,
    });
    for (const body of [old.body, cur.body]) {
      expect(Object.keys(body).sort()).not.toEqual(expect.arrayContaining(['dob']));
      expect(JSON.stringify(body)).not.toMatch(/photo|dob|phone|pdf/i);
    }

    // A withdrawal says WITHDRAWN.
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000002', 1)));
    await applyEvent(t.db, handlers.AdmitCardRevoked, revoked('C0000002', 1, 'WITHDRAWN: candidature cancelled'));
    expect((await request(app).get(`/verify/${qrToken('card-C0000002-v1')}`)).body.status).toBe('WITHDRAWN');
    expect((await checkInvariants(t.db)).every((r) => r.ok)).toBe(true);
  });

  it('an older card event after a newer one is ignored', async () => {
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 2)));
    await applyEvent(t.db, handlers.AdmitCardRevoked, revoked('C0000001', 1, 'SEAT_CHANGED')); // for a card we never saw
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 1)));
    const status = await request(app).get('/cards/C0000001/status').set('authorization', tokenFor('C0000001'));
    expect(status.body).toMatchObject({ status: 'VALID', version: 2, seatNo: 43 });
    expect((await request(app).get(`/verify/${qrToken('card-C0000001-v1')}`)).body.status).toBe('REPLACED');
    expect((await checkInvariants(t.db)).find((r) => r.id === 'public-query.one-valid-card')?.ok).toBe(true);
  });

  it('tampered QR token is rejected', async () => {
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 1)));
    const good = qrToken('card-C0000001-v1');
    expect((await request(app).get(`/verify/${good}`)).status).toBe(200);
    const flipped = good.slice(0, -1) + (good.endsWith('0') ? '1' : '0');
    expect((await request(app).get(`/verify/${flipped}`)).status).toBe(404);
    const forged = `card-C0000002-v1.${good.split('.').pop()}`; // someone else's card id, this card's signature
    expect((await request(app).get(`/verify/${forged}`)).status).toBe(404);
    expect((await request(app).get('/verify/card-C0000001-v1')).status).toBe(404);
  });

  it('v2 AdmitCardIssued is read by this v1 consumer', async () => {
    expect(handlers.AdmitCardIssued.version).toBe(1);
    const seen: EventEnvelope<any>[] = [];
    const spy = { version: handlers.AdmitCardIssued.version, handle: async (e: EventEnvelope<any>, tx: any) => { seen.push(e); await handlers.AdmitCardIssued.handle(e, tx); } };
    const v2 = issued(card('C0000001', 1, { reportingTime: '2026-12-12 08:00' }) as any, { version: 2 });
    expect(await applyEvent(t.db, spy, v2)).toBe('applied');
    expect(seen[0].version).toBe(1);
    expect(seen[0].payload).not.toHaveProperty('reportingTime');
    const res = await request(app).get(`/verify/${qrToken('card-C0000001-v1')}`);
    expect(res.body).toMatchObject({ status: 'VALID', version: 1, centreName: 'Govt PU College, Bhadragiri' });
  });

  it('status shows QUEUED with run progress before the card exists', async () => {
    const progress = (done: number) => fakeEvent('AdmitCardRunProgress', { runId: 'run-1', total: 1000, done }, { aggregateId: 'run:run-1', aggregateVersion: done, producer: 'admit-cards' });
    await applyEvent(t.db, handlers.AdmitCardRunProgress, progress(400));
    await applyEvent(t.db, handlers.AdmitCardRunProgress, progress(200)); // late, older progress
    const queued = await request(app).get('/cards/C0000001/status').set('authorization', tokenFor('C0000001'));
    expect(queued.status).toBe(200);
    expect(queued.body).toMatchObject({ status: 'QUEUED', run: { done: 400, total: 1000 } });
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 1)));
    const ready = await request(app).get('/cards/C0000001/status').set('authorization', tokenFor('C0000001'));
    expect(ready.body).toMatchObject({ status: 'VALID', version: 1, centreName: 'Govt PU College, Bhadragiri', date: '2026-12-12' });
  });

  it('other candidate is forbidden', async () => {
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000002', 1)));
    await setClock(at(MINUTE, -60_000));
    await stage(1, MINUTE, [row('C0000001'), row('C0000002')]);
    await setClock(at(MINUTE, 1000));
    const a = tokenFor('C0000001');
    expect((await request(app).get('/cards/C0000002/status').set('authorization', a)).status).toBe(403);
    expect((await request(app).get('/results/C0000002').set('authorization', a)).status).toBe(403);
    expect((await request(app).get('/results/C0000001').set('authorization', a)).status).toBe(200);
    expect((await request(app).get('/cards/C0000002/status').set('authorization', staff('helpdesk'))).status).toBe(200);
    expect((await request(app).get('/results/C0000002').set('authorization', staff('helpdesk'))).status).toBe(200);
    expect((await request(app).get('/cards/C0000002/status')).status).toBe(401);
    expect((await request(app).post('/internal/rebuild').set('authorization', a)).status).toBe(403);
  });
});

describe('rebuild and invariants', () => {
  it('rebuild replays the producers feeds into empty tables', async () => {
    await setClock(at(MINUTE, -60_000));
    // Something already in the read model that the feeds do not contain: must be gone afterwards.
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000009', 1)));

    const key = `test/${randomUUID()}/rev-1.jsonl`;
    await s3.put(buckets.results, key, [row('C0000001'), row('C0000002', { rank: 2 })].map((r) => JSON.stringify(r)).join('\n'), 'application/x-ndjson');
    const feeds: Record<string, EventEnvelope<any>[]> = {
      ac: [
        issued(card('C0000001', 1)),
        issued(card('C0000001', 2, { reportingTime: '2026-12-12 08:00' }) as any, { version: 2 }),
        revoked('C0000001', 1, 'PHOTO_UPDATED'),
        fakeEvent('AdmitCardRunProgress', { runId: 'run-1', total: 2, done: 2 }),
      ],
      sc: [stagedEvent(1, MINUTE, key, 2)],
    };
    const feedApp = express();
    feedApp.get('/:src/internal/feed', (req, res) => {
      const list = (feeds[req.params.src] ?? []).map((e, i) => ({ ...e, seq: i + 1 }));
      const after = Number(req.query.after ?? 0);
      const types = String(req.query.types ?? '').split(',');
      const limit = Number(req.query.limit ?? 500);
      const page = list.filter((e) => e.seq > after && types.includes(e.type as EventType)).slice(0, Math.min(limit, 2));
      res.json({ events: page, nextAfter: page.length ? page[page.length - 1].seq : after });
    });
    const server: Server = await new Promise((resolve) => { const s = feedApp.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const saved = { s: process.env.URL_SCORING, a: process.env.URL_ADMIT_CARDS };
    process.env.URL_ADMIT_CARDS = `http://127.0.0.1:${port}/ac`;
    process.env.URL_SCORING = `http://127.0.0.1:${port}/sc`;
    try {
      const res = await request(app).post('/internal/rebuild').set('authorization', staff('ops'));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ events: { 'admit-cards': 4, scoring: 1 }, failed: 0, tables: { cards: 2, runs: 1, revisions: 1, results: 2 } });
    } finally {
      server.close();
      process.env.URL_SCORING = saved.s;
      process.env.URL_ADMIT_CARDS = saved.a;
      if (saved.s === undefined) delete process.env.URL_SCORING;
      if (saved.a === undefined) delete process.env.URL_ADMIT_CARDS;
    }
    expect((await request(app).get(`/verify/${qrToken('card-C0000009-v1')}`)).status).toBe(404);
    expect((await request(app).get(`/verify/${qrToken('card-C0000001-v1')}`)).body.status).toBe('REPLACED');
    expect((await request(app).get(`/verify/${qrToken('card-C0000001-v2')}`)).body.status).toBe('VALID');
    await setClock(at(MINUTE, 1000));
    expect((await lookup(app, 'C0000002')).body.rank).toBe(2);
    expect((await checkInvariants(t.db)).every((r) => r.ok)).toBe(true);
  });

  it('rebuild refuses to start when a producer is unreachable', async () => {
    await applyEvent(t.db, handlers.AdmitCardIssued, issued(card('C0000001', 1)));
    const saved = process.env.URL_SCORING;
    process.env.URL_SCORING = 'http://127.0.0.1:9';
    try {
      const res = await request(app).post('/internal/rebuild').set('authorization', staff('ops'));
      expect(res.status).toBe(503);
    } finally {
      if (saved === undefined) delete process.env.URL_SCORING;
      else process.env.URL_SCORING = saved;
    }
    // Nothing was truncated.
    expect((await request(app).get(`/verify/${qrToken('card-C0000001-v1')}`)).status).toBe(200);
  });

  it('staging rejects a file whose row count does not match', async () => {
    const key = `test/${randomUUID()}/rev-1.jsonl`;
    await s3.put(buckets.results, key, JSON.stringify(row('C0000001')) + '\n', 'application/x-ndjson');
    await expect(applyEvent(t.db, handlers.ResultRevisionStaged, stagedEvent(1, MINUTE, key, 2))).rejects.toThrow(/rows/);
    const invariants = await checkInvariants(t.db);
    expect(invariants.map((r) => r.id)).toEqual(['public-query.revision-complete', 'public-query.one-valid-card', 'public-query.not-early']);
    expect(invariants.every((r) => r.ok)).toBe(true);
  });
});
