import { createHmac, timingSafeEqual } from 'node:crypto';
import { createLogger, currentTraceId, env, intEnv } from '@ph/platform';
import { GatewayUnavailable, type GatewayClient, type StatusAnswer } from './gateway';

/**
 * Dodo Payments (test mode by default) behind the same GatewayClient as the simulator.
 *
 * Dodo is a hosted checkout: `charge` opens a checkout session and returns its link; the candidate
 * pays on Dodo's page and comes back. Nothing here trusts the redirect or the webhook: as with the
 * simulator, the order is settled only by asking Dodo (GET /checkouts/{id}, then GET /payments/{id}),
 * so every rule in core.ts (one charge per order, duplicate captures refunded, refunds exactly once)
 * holds unchanged. Webhooks, when configured, only make that check happen sooner.
 *
 * API used (https://docs.dodopayments.com): POST /checkouts, GET /checkouts/{id}, GET /payments/{id},
 * POST /refunds (Idempotency-Key), GET/POST /products. Amounts are in the smallest currency unit.
 */
export interface DodoConfig {
  apiKey: string;
  /** https://test.dodopayments.com (test mode) or https://live.dodopayments.com. */
  baseUrl: string;
  /** Our web app, for the return link after checkout. */
  webUrl: string;
  currency: string;
  timeoutMs: number;
  /** Optional fixed product ids; otherwise products are found by name, or created once. */
  productIds: Partial<Record<'EXAM_FEE' | 'OBJECTION', string>>;
  /** Optional Dodo brand for the fee products: checkout shows the brand's name and logo. */
  brandId?: string;
}

export function dodoConfigFromEnv(): DodoConfig {
  return {
    apiKey: env('DODO_API_KEY', ''),
    baseUrl: env('DODO_BASE_URL', 'https://test.dodopayments.com').replace(/\/+$/, ''),
    webUrl: env('WEB_URL', 'http://localhost:8080').replace(/\/+$/, ''),
    currency: env('DODO_CURRENCY', 'INR'),
    timeoutMs: intEnv('DODO_TIMEOUT_MS', 10_000),
    productIds: {
      ...(process.env.DODO_PRODUCT_EXAM_FEE ? { EXAM_FEE: process.env.DODO_PRODUCT_EXAM_FEE } : {}),
      ...(process.env.DODO_PRODUCT_OBJECTION ? { OBJECTION: process.env.DODO_PRODUCT_OBJECTION } : {}),
    },
    ...(process.env.DODO_BRAND_ID ? { brandId: process.env.DODO_BRAND_ID } : {}),
  };
}

/** A session can still be paid until it expires (24 h by default); a little margin on top. */
export const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000 + 10 * 60 * 1000;

const PRODUCT_NAMES = { EXAM_FEE: 'ParikshaHub exam fee', OBJECTION: 'ParikshaHub objection fee' } as const;
const log = createLogger('payments.dodo');

export function dodoGateway(cfg: DodoConfig = dodoConfigFromEnv(), now: () => number = Date.now): GatewayClient {
  if (!cfg.apiKey) throw new Error('PAYMENT_GATEWAY=dodo needs DODO_API_KEY (put it in .env, never in git)');
  const products = new Map<string, Promise<string>>();

  async function call(method: 'GET' | 'POST', path: string, body?: unknown, idempotencyKey?: string) {
    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${cfg.apiKey}`,
          'content-type': 'application/json',
          'x-trace-id': currentTraceId(),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      throw new GatewayUnavailable(`dodo ${method} ${path}: ${(err as Error).name === 'TimeoutError' ? 'timed out' : (err as Error).message}`, err);
    }
    const text = await res.text().catch(() => '');
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    // Rate limits and server errors are "ask again later", never "declined".
    if (res.status === 429 || res.status >= 500) throw new GatewayUnavailable(`dodo ${method} ${path} answered ${res.status}`);
    return { status: res.status, json };
  }

  /** The product for this fee: configured, found by name and price, or created once. */
  function productFor(purpose: 'EXAM_FEE' | 'OBJECTION', amountPaise: number): Promise<string> {
    const fixed = cfg.productIds[purpose];
    if (fixed) return Promise.resolve(fixed);
    const key = `${purpose}:${amountPaise}:${cfg.currency}${cfg.brandId ? `:${cfg.brandId}` : ''}`;
    let p = products.get(key);
    if (!p) {
      p = (async () => {
        const list = await call('GET', '/products?page_size=100');
        const found = (list.json?.items ?? []).find(
          (x: any) =>
            x.name === PRODUCT_NAMES[purpose] && Number(x.price) === amountPaise && String(x.currency) === cfg.currency && !x.is_recurring &&
            (!cfg.brandId || x.brand_id === cfg.brandId),
        );
        if (found) return String(found.product_id);
        const created = await call(
          'POST',
          '/products',
          {
            name: PRODUCT_NAMES[purpose],
            description: purpose === 'EXAM_FEE' ? 'Written exam fee (one per applicant)' : 'Answer-key objection fee (per question, refunded if upheld)',
            tax_category: 'digital_products',
            ...(cfg.brandId ? { brand_id: cfg.brandId } : {}),
            // Tax-inclusive, so the amount charged is exactly the fee the ledger expects.
            price: { type: 'one_time_price', price: amountPaise, currency: cfg.currency, discount: 0, purchasing_power_parity: false, tax_inclusive: true },
          },
          `parikshahub-product-${key}`,
        );
        if (created.status >= 400 || !created.json?.product_id) throw new Error(`dodo could not create the ${purpose} product: ${JSON.stringify(created.json)}`);
        log.info({ purpose, productId: created.json.product_id }, 'created Dodo product');
        return String(created.json.product_id);
      })();
      p.catch(() => products.delete(key));
      products.set(key, p);
    }
    return p;
  }

  return {
    name: 'dodo',
    get callbackUrl() {
      return `${cfg.webUrl}/api/payments/gateway/dodo/webhook`;
    },

    async charge(req) {
      const productId = await productFor(req.purpose, req.amountPaise);
      const page = req.purpose === 'EXAM_FEE' ? 'fee' : 'objections';
      // One session per attempt: the same key always returns the same session, so a retried
      // request after a time-out cannot open a second one.
      const r = await call(
        'POST',
        '/checkouts',
        {
          product_cart: [{ product_id: productId, quantity: 1 }],
          billing_address: { country: 'IN' },
          return_url: `${cfg.webUrl}/candidate/${page}?order=${encodeURIComponent(req.orderId)}`,
          metadata: { attemptId: req.attemptId, orderId: req.orderId, candidateId: req.candidateId, purpose: req.purpose },
        },
        `parikshahub-attempt-${req.attemptId}`,
      );
      if (r.status >= 400 || !r.json?.session_id || !r.json?.checkout_url) {
        log.warn({ attemptId: req.attemptId, status: r.status, body: r.json }, 'dodo refused the checkout session');
        return { attemptId: req.attemptId, status: 'FAILED' };
      }
      return { attemptId: req.attemptId, status: 'PENDING', gatewayRef: String(r.json.session_id), checkoutUrl: String(r.json.checkout_url) };
    },

    async status(_attemptId, gatewayRef): Promise<StatusAnswer> {
      // No session id: the create call never came back, so nobody was sent to pay.
      if (!gatewayRef) return { status: 'UNKNOWN', captures: [] };
      const s = await call('GET', `/checkouts/${encodeURIComponent(gatewayRef)}`);
      if (s.status === 404) return { status: 'UNKNOWN', captures: [] };
      if (s.status >= 400) throw new GatewayUnavailable(`dodo GET /checkouts answered ${s.status}`);
      const expired = now() - new Date(s.json.created_at ?? 0).getTime() > SESSION_LIFETIME_MS;
      const paymentId: string | null = s.json.payment_id ?? null;
      if (paymentId) {
        const p = await call('GET', `/payments/${encodeURIComponent(paymentId)}`);
        if (p.status >= 400) throw new GatewayUnavailable(`dodo GET /payments answered ${p.status}`);
        if (p.json.status === 'succeeded') {
          return { status: 'SUCCESS', gatewayTxnId: paymentId, captures: [{ gatewayTxnId: paymentId, amountPaise: Number(p.json.total_amount) }] };
        }
      }
      // A declined card is not the end: the candidate can try again on the same page until the
      // session expires. Only an expired, unpaid session is a failed attempt.
      return expired ? { status: 'FAILED', captures: [] } : { status: 'PENDING', captures: [] };
    },

    async refund(req, idempotencyKey) {
      const paymentId = req.gatewayTxnId ?? req.chargeTxnId;
      if (!paymentId) throw new Error(`refund for order ${req.orderId} has no Dodo payment to refund`);
      // Dodo keeps idempotency keys for 24 h; the payment's own refund list covers any later retry.
      const p = await call('GET', `/payments/${encodeURIComponent(paymentId)}`);
      if (p.status >= 400) throw new GatewayUnavailable(`dodo GET /payments answered ${p.status}`);
      const prior = (p.json.refunds ?? []).find((x: any) => ['succeeded', 'pending', 'review'].includes(String(x.status)));
      if (prior) return { refundId: String(prior.refund_id), amountPaise: req.amountPaise };
      const r = await call('POST', '/refunds', { payment_id: paymentId, reason: `ParikshaHub ${idempotencyKey}`, metadata: { orderId: req.orderId, key: idempotencyKey } }, idempotencyKey);
      if (r.status >= 400 || !r.json?.refund_id) throw new GatewayUnavailable(`dodo POST /refunds answered ${r.status}: ${JSON.stringify(r.json)}`);
      return { refundId: String(r.json.refund_id), amountPaise: req.amountPaise };
    },
  };
}

/**
 * Standard Webhooks signature check (what Dodo uses): HMAC-SHA256 over
 * "<webhook-id>.<webhook-timestamp>.<raw body>" with the base64 secret after "whsec_", base64
 * encoded; the header may list several "v1,<sig>" entries. Timestamps over 5 minutes away are
 * refused, so a captured request cannot be replayed later. Uses real time, not the shared clock.
 */
export function verifyDodoWebhook(
  secret: string,
  headers: { id?: string; timestamp?: string; signature?: string },
  rawBody: string,
  nowMs: number = Date.now(),
): boolean {
  if (!secret || !headers.id || !headers.timestamp || !headers.signature) return false;
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > 300) return false;
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const expected = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.${rawBody}`).digest();
  return headers.signature.split(' ').some((part) => {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) return false;
    const got = Buffer.from(sig, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
