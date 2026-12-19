import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { dodoGateway, SESSION_LIFETIME_MS, verifyDodoWebhook, type DodoConfig } from '../src/dodo';
import { GatewayUnavailable } from '../src/gateway';

/** Dodo Payments adapter against a fake Dodo API: no network, no key. */
const cfg: DodoConfig = {
  apiKey: 'test-key',
  baseUrl: 'https://dodo.test',
  webUrl: 'http://localhost:8080',
  currency: 'INR',
  timeoutMs: 1000,
  productIds: { EXAM_FEE: 'pdt_exam', OBJECTION: 'pdt_obj' },
};
const NOW = Date.parse('2026-12-20T10:00:00Z');

type Call = { method: string; path: string; body?: any; headers: Record<string, string> };
function fakeDodo(routes: Record<string, (c: Call) => { status?: number; json: unknown }>) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const c: Call = { method: init.method ?? 'GET', path: u.pathname + u.search, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers as Record<string, string> };
    calls.push(c);
    const route = routes[`${c.method} ${u.pathname}`];
    if (!route) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    const r = route(c);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('dodo gateway', () => {
  const req = { attemptId: 'att-1', orderId: 'ord-1', amountPaise: 50_000, purpose: 'EXAM_FEE' as const, candidateId: 'C1' };

  it('charge opens one checkout session per attempt and returns its page', async () => {
    const calls = fakeDodo({ 'POST /checkouts': () => ({ json: { session_id: 'cks_1', checkout_url: 'https://checkout.dodo.test/cks_1' } }) });
    const answer = await dodoGateway(cfg, () => NOW).charge(req);
    expect(answer).toEqual({ attemptId: 'att-1', status: 'PENDING', gatewayRef: 'cks_1', checkoutUrl: 'https://checkout.dodo.test/cks_1' });
    expect(calls[0].headers['idempotency-key']).toBe('parikshahub-attempt-att-1');
    expect(calls[0].headers.authorization).toBe('Bearer test-key');
    expect(calls[0].body.product_cart).toEqual([{ product_id: 'pdt_exam', quantity: 1 }]);
    expect(calls[0].body.metadata).toMatchObject({ attemptId: 'att-1', orderId: 'ord-1' });
    expect(calls[0].body.return_url).toBe('http://localhost:8080/candidate/fee?order=ord-1');
  });

  it('a refused session is FAILED; a 5xx or 429 is "ask again later", never a decline', async () => {
    fakeDodo({ 'POST /checkouts': () => ({ status: 422, json: { code: 'INVALID' } }) });
    expect((await dodoGateway(cfg).charge(req)).status).toBe('FAILED');
    fakeDodo({ 'POST /checkouts': () => ({ status: 503, json: {} }) });
    await expect(dodoGateway(cfg).charge(req)).rejects.toBeInstanceOf(GatewayUnavailable);
    fakeDodo({ 'POST /checkouts': () => ({ status: 429, json: {} }) });
    await expect(dodoGateway(cfg).charge(req)).rejects.toBeInstanceOf(GatewayUnavailable);
  });

  it('status: only a succeeded payment is a capture; unpaid stays PENDING until the session expires', async () => {
    const created = new Date(NOW - 60_000).toISOString();
    const gw = dodoGateway(cfg, () => NOW);
    fakeDodo({ 'GET /checkouts/cks_1': () => ({ json: { id: 'cks_1', created_at: created, payment_id: null, payment_status: null } }) });
    expect((await gw.status('att-1', 'cks_1')).status).toBe('PENDING');

    fakeDodo({
      'GET /checkouts/cks_1': () => ({ json: { id: 'cks_1', created_at: created, payment_id: 'pay_1', payment_status: 'failed' } }),
      'GET /payments/pay_1': () => ({ json: { payment_id: 'pay_1', status: 'failed', total_amount: 50_000 } }),
    });
    // A declined card can be retried on the same page: not the end of the attempt.
    expect((await gw.status('att-1', 'cks_1')).status).toBe('PENDING');

    fakeDodo({
      'GET /checkouts/cks_1': () => ({ json: { id: 'cks_1', created_at: created, payment_id: 'pay_2', payment_status: 'succeeded' } }),
      'GET /payments/pay_2': () => ({ json: { payment_id: 'pay_2', status: 'succeeded', total_amount: 50_000, currency: 'INR' } }),
    });
    expect(await gw.status('att-1', 'cks_1')).toEqual({ status: 'SUCCESS', gatewayTxnId: 'pay_2', captures: [{ gatewayTxnId: 'pay_2', amountPaise: 50_000 }] });

    const old = new Date(NOW - SESSION_LIFETIME_MS - 1000).toISOString();
    fakeDodo({ 'GET /checkouts/cks_1': () => ({ json: { id: 'cks_1', created_at: old, payment_id: null, payment_status: null } }) });
    expect((await gw.status('att-1', 'cks_1')).status).toBe('FAILED');
  });

  it('status without a session id, or for a session Dodo does not know, is UNKNOWN', async () => {
    fakeDodo({});
    const gw = dodoGateway(cfg, () => NOW);
    expect((await gw.status('att-1', null)).status).toBe('UNKNOWN');
    expect((await gw.status('att-1', 'cks_missing')).status).toBe('UNKNOWN');
  });

  it('refund pays back the charge once: an existing refund on the payment is returned, not repeated', async () => {
    let posted = 0;
    const calls = fakeDodo({
      'GET /payments/pay_1': () => ({ json: { payment_id: 'pay_1', status: 'succeeded', refunds: posted ? [{ refund_id: 'ref_1', status: 'succeeded' }] : [] } }),
      'POST /refunds': () => {
        posted++;
        return { json: { refund_id: 'ref_1', status: 'pending', amount: 10_000 } };
      },
    });
    const gw = dodoGateway(cfg, () => NOW);
    const first = await gw.refund({ orderId: 'ord-2', amountPaise: 10_000, chargeTxnId: 'pay_1' }, 'refund:obj-1');
    const again = await gw.refund({ orderId: 'ord-2', amountPaise: 10_000, chargeTxnId: 'pay_1' }, 'refund:obj-1');
    expect(first).toEqual({ refundId: 'ref_1', amountPaise: 10_000 });
    expect(again).toEqual(first);
    expect(posted).toBe(1);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.headers['idempotency-key']).toBe('refund:obj-1');
    expect(post.body.payment_id).toBe('pay_1');
  });

  it('finds the fee product by name and price, or creates it once', async () => {
    let created = 0;
    fakeDodo({
      'GET /products': () => ({ json: { items: [] } }),
      'POST /products': (c) => {
        created++;
        expect(c.body.price).toMatchObject({ type: 'one_time_price', price: 50_000, currency: 'INR', tax_inclusive: true });
        return { json: { product_id: 'pdt_new' } };
      },
      'POST /checkouts': (c) => ({ json: { session_id: `cks_${c.body.metadata.attemptId}`, checkout_url: 'https://checkout.dodo.test/x' } }),
    });
    const gw = dodoGateway({ ...cfg, productIds: {} }, () => NOW);
    await Promise.all([gw.charge(req), gw.charge({ ...req, attemptId: 'att-2' })]);
    expect(created).toBe(1);
  });
});

describe('dodo brand', () => {
  it('with DODO_BRAND_ID, fee products are created under that brand and other brands are not reused', async () => {
    let body: any;
    fakeDodo({
      'GET /products': () => ({ json: { items: [{ product_id: 'pdt_other', name: 'ParikshaHub exam fee', price: 50_000, currency: 'INR', is_recurring: false, brand_id: 'bnd_main' }] } }),
      'POST /products': (c) => {
        body = c.body;
        return { json: { product_id: 'pdt_branded' } };
      },
      'POST /checkouts': () => ({ json: { session_id: 'cks_b', checkout_url: 'https://checkout.dodo.test/b' } }),
    });
    const gw = dodoGateway({ ...cfg, productIds: {}, brandId: 'bnd_ph' }, () => NOW);
    await gw.charge({ attemptId: 'att-b', orderId: 'ord-b', amountPaise: 50_000, purpose: 'EXAM_FEE', candidateId: 'C2' });
    expect(body.brand_id).toBe('bnd_ph');
  });
});

describe('dodo webhook signature (Standard Webhooks)', () => {
  const key = Buffer.from('a-test-signing-secret-of-some-length');
  const secret = `whsec_${key.toString('base64')}`;
  const body = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: 'pay_1' } });
  const sign = (id: string, ts: number, raw: string) => `v1,${createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64')}`;
  const ts = Math.floor(NOW / 1000);

  it('accepts a correct signature, also among several', () => {
    expect(verifyDodoWebhook(secret, { id: 'msg_1', timestamp: String(ts), signature: sign('msg_1', ts, body) }, body, NOW)).toBe(true);
    expect(verifyDodoWebhook(secret, { id: 'msg_1', timestamp: String(ts), signature: `v1,bm90LWl0 ${sign('msg_1', ts, body)}` }, body, NOW)).toBe(true);
  });

  it('refuses a changed body, another id, a stale timestamp, a missing header or the wrong secret', () => {
    const sig = sign('msg_1', ts, body);
    expect(verifyDodoWebhook(secret, { id: 'msg_1', timestamp: String(ts), signature: sig }, body.replace('pay_1', 'pay_2'), NOW)).toBe(false);
    expect(verifyDodoWebhook(secret, { id: 'msg_2', timestamp: String(ts), signature: sig }, body, NOW)).toBe(false);
    expect(verifyDodoWebhook(secret, { id: 'msg_1', timestamp: String(ts), signature: sig }, body, NOW + 6 * 60_000)).toBe(false);
    expect(verifyDodoWebhook(secret, { id: 'msg_1', timestamp: String(ts) }, body, NOW)).toBe(false);
    expect(verifyDodoWebhook(`whsec_${Buffer.from('other').toString('base64')}`, { id: 'msg_1', timestamp: String(ts), signature: sig }, body, NOW)).toBe(false);
  });
});
