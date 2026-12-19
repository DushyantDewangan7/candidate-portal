import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import { clock, createApp, createLogger, currentTraceId, faults, finishApp, hmacHex, HttpError, sleep } from '@ph/platform';

/**
 * Payment gateway simulator. State is in memory; fault switches live in platform `faults` under
 * component 'payment-gateway' (GET/POST /_faults, or ops). Switches:
 *   timeoutFirst        the first /charge for an order answers only after timeoutDelayMs (default
 *                       8000); the charge still happens and the callback is still sent at once
 *   timeoutDelayMs      delay used by timeoutFirst
 *   duplicateCallback   send the success callback twice, concurrently
 *   holdLateCallback    hold the duplicate callback until POST /_release (implies a duplicate);
 *                       the runner advances the system clock an hour first: "an hour late"
 *   statusDisagrees     n: the first n status queries for an attempt answer PENDING even though
 *                       it succeeded (true = 1)
 *   doubleCapture       capture twice for the same attempt: two txn ids, two callbacks
 *   failRate            0..1 share of charges declined
 *   dropCallback        never send callbacks (only the status query tells the truth)
 */
export const COMPONENT = 'payment-gateway';
export const FAULT_KEYS = [
  'timeoutFirst', 'timeoutDelayMs', 'duplicateCallback', 'holdLateCallback', 'statusDisagrees', 'doubleCapture', 'failRate', 'dropCallback',
] as const;

interface Capture {
  gatewayTxnId: string;
  amountPaise: number;
  at: string;
}
interface SimAttempt {
  attemptId: string;
  orderId: string;
  amountPaise: number;
  callbackUrl: string;
  status: 'SUCCESS' | 'FAILED';
  captures: Capture[];
  statusQueries: number;
  createdAt: string;
}
interface SimRefund {
  refundId: string;
  idempotencyKey: string;
  orderId: string;
  amountPaise: number;
  gatewayTxnId?: string;
  at: string;
}
interface Callback {
  url: string;
  body: { attemptId: string; orderId: string; gatewayTxnId: string; status: 'SUCCESS'; amountPaise: number };
  traceId: string;
}

export interface OrderLedger {
  charges: { gatewayTxnId: string; attemptId: string; amountPaise: number; at: string }[];
  refunds: { refundId: string; idempotencyKey: string; amountPaise: number; gatewayTxnId?: string; at: string }[];
  chargedPaise: number;
  refundedPaise: number;
  netPaise: number;
}

export interface GatewaySimulator {
  app: Express;
  /** Clears attempts, refunds, held callbacks and the fault switches. */
  reset(): Promise<void>;
  /** Resolves when no callback delivery is in flight. */
  idle(): Promise<void>;
  /** Sends the held (late) callbacks now; returns the HTTP status of each delivery. */
  release(): Promise<number[]>;
  ledger(orderId?: string): { orders: Record<string, OrderLedger>; totals: { chargedPaise: number; refundedPaise: number; netPaise: number } };
  /** Every capture so far, newest last (tests replay callbacks from this). */
  captures(): { attemptId: string; orderId: string; gatewayTxnId: string; amountPaise: number; callbackUrl: string }[];
  sign(rawBody: string): string;
}

const ChargeBody = z.object({
  attemptId: z.string().min(1),
  orderId: z.string().min(1),
  amountPaise: z.number().int().positive(),
  callbackUrl: z.string().url(),
});
const RefundBody = z.object({ orderId: z.string().min(1), amountPaise: z.number().int().positive(), gatewayTxnId: z.string().optional() });
const FaultsBody = z.partialRecord(z.enum(FAULT_KEYS), z.union([z.boolean(), z.number(), z.null()]));

export function createGatewaySimulator(opts: { secret?: string } = {}): GatewaySimulator {
  const secret = opts.secret ?? process.env.PGW_SECRET ?? 'dev-only-pgw-secret';
  const logger = createLogger(COMPONENT);
  const attempts = new Map<string, SimAttempt>();
  const chargeCalls = new Map<string, number>();
  const refunds = new Map<string, SimRefund>();
  let held: Callback[] = [];
  const inflight = new Set<Promise<unknown>>();

  const sign = (raw: string) => hmacHex(secret, raw);

  /** Like a real gateway: retries a callback on network errors and 5xx, not on 4xx. */
  async function deliver(cb: Callback): Promise<number> {
    const raw = JSON.stringify(cb.body);
    const headers = { 'content-type': 'application/json', 'x-pgw-signature': sign(raw), 'x-trace-id': cb.traceId };
    for (let i = 0; i < 4; i++) {
      try {
        const res = await fetch(cb.url, { method: 'POST', headers, body: raw, signal: AbortSignal.timeout(5000) });
        await res.arrayBuffer().catch(() => undefined);
        if (res.status < 500) return res.status;
      } catch {
        /* retry below */
      }
      await sleep(200 * 2 ** i);
    }
    logger.warn({ url: cb.url, gatewayTxnId: cb.body.gatewayTxnId }, 'callback undeliverable');
    return 0;
  }
  const send = (cb: Callback) => {
    const p = deliver(cb);
    inflight.add(p);
    void p.then(() => inflight.delete(p));
    return p;
  };

  const capture = (a: SimAttempt): Capture => ({ gatewayTxnId: `pgw_txn_${randomUUID().replace(/-/g, '').slice(0, 20)}`, amountPaise: a.amountPaise, at: clock.nowIso() });
  const callbackFor = (a: SimAttempt, c: Capture, traceId: string): Callback => ({
    url: a.callbackUrl,
    body: { attemptId: a.attemptId, orderId: a.orderId, gatewayTxnId: c.gatewayTxnId, status: 'SUCCESS', amountPaise: c.amountPaise },
    traceId,
  });
  const chargeAnswer = (a: SimAttempt) => ({ attemptId: a.attemptId, orderId: a.orderId, status: a.status, gatewayTxnId: a.captures[0]?.gatewayTxnId });

  function ledger(orderId?: string) {
    const orders: Record<string, OrderLedger> = {};
    const entry = (id: string) => (orders[id] ??= { charges: [], refunds: [], chargedPaise: 0, refundedPaise: 0, netPaise: 0 });
    for (const a of attempts.values()) {
      if (orderId && a.orderId !== orderId) continue;
      for (const c of a.captures) entry(a.orderId).charges.push({ gatewayTxnId: c.gatewayTxnId, attemptId: a.attemptId, amountPaise: c.amountPaise, at: c.at });
    }
    for (const r of refunds.values()) {
      if (orderId && r.orderId !== orderId) continue;
      entry(r.orderId).refunds.push({ refundId: r.refundId, idempotencyKey: r.idempotencyKey, amountPaise: r.amountPaise, gatewayTxnId: r.gatewayTxnId, at: r.at });
    }
    const totals = { chargedPaise: 0, refundedPaise: 0, netPaise: 0 };
    for (const o of Object.values(orders)) {
      o.chargedPaise = o.charges.reduce((s, c) => s + c.amountPaise, 0);
      o.refundedPaise = o.refunds.reduce((s, r) => s + r.amountPaise, 0);
      o.netPaise = o.chargedPaise - o.refundedPaise;
      totals.chargedPaise += o.chargedPaise;
      totals.refundedPaise += o.refundedPaise;
    }
    totals.netPaise = totals.chargedPaise - totals.refundedPaise;
    return { orders, totals };
  }

  const app = createApp(COMPONENT, logger);

  app.post('/charge', async (req, res) => {
    const body = ChargeBody.parse(req.body);
    const f = await faults.get(COMPONENT);
    const existing = attempts.get(body.attemptId);
    if (existing) {
      // Same attempt id again (a client retry): the same outcome, never a new capture.
      res.json(chargeAnswer(existing));
      return;
    }
    const n = (chargeCalls.get(body.orderId) ?? 0) + 1;
    chargeCalls.set(body.orderId, n);
    const a: SimAttempt = {
      ...body,
      status: Math.random() < Number(f.failRate ?? 0) ? 'FAILED' : 'SUCCESS',
      captures: [],
      statusQueries: 0,
      createdAt: clock.nowIso(),
    };
    if (a.status === 'SUCCESS') {
      a.captures.push(capture(a));
      if (f.doubleCapture) a.captures.push(capture(a));
    }
    attempts.set(a.attemptId, a);

    if (a.status === 'SUCCESS' && !f.dropCallback) {
      const traceId = currentTraceId();
      const now = a.captures.map((c) => callbackFor(a, c, traceId));
      if (f.duplicateCallback || f.holdLateCallback) {
        const dup = callbackFor(a, a.captures[0], traceId);
        if (f.holdLateCallback) held.push(dup);
        else now.push(dup);
      }
      for (const cb of now) void send(cb);
    }

    if (f.timeoutFirst && n === 1) await sleep(Number(f.timeoutDelayMs ?? 8000));
    res.json(chargeAnswer(a));
  });

  app.get('/status/:attemptId', async (req, res) => {
    const a = attempts.get(String(req.params.attemptId));
    if (!a) {
      res.status(404).json({ error: 'unknown_attempt', status: 'UNKNOWN' });
      return;
    }
    const f = await faults.get(COMPONENT);
    a.statusQueries += 1;
    if (a.status === 'SUCCESS' && a.statusQueries <= Number(f.statusDisagrees ?? 0)) {
      res.json({ attemptId: a.attemptId, orderId: a.orderId, status: 'PENDING', captures: [] });
      return;
    }
    res.json({
      attemptId: a.attemptId,
      orderId: a.orderId,
      status: a.status,
      gatewayTxnId: a.captures[0]?.gatewayTxnId,
      amountPaise: a.amountPaise,
      captures: a.captures.map((c) => ({ gatewayTxnId: c.gatewayTxnId, amountPaise: c.amountPaise })),
    });
  });

  /** Same Idempotency-Key → the same refund, however often it is asked for. Never more than was captured. */
  app.post('/refund', (req, res) => {
    const key = req.header('idempotency-key');
    if (!key) throw new HttpError(400, 'idempotency_key_required', 'Send an Idempotency-Key header');
    const body = RefundBody.parse(req.body);
    const existing = refunds.get(key);
    if (existing) {
      if (existing.orderId !== body.orderId || existing.amountPaise !== body.amountPaise) {
        throw new HttpError(422, 'idempotency_key_reused', 'This key was used for a different refund');
      }
      res.json({ ...existing, replayed: true });
      return;
    }
    const mine = ledger(body.orderId).orders[body.orderId];
    if (body.gatewayTxnId && !mine?.charges.some((c) => c.gatewayTxnId === body.gatewayTxnId)) {
      throw new HttpError(422, 'unknown_capture', 'No such capture on this order');
    }
    if (!mine || mine.netPaise < body.amountPaise) throw new HttpError(422, 'exceeds_captured', 'Refund is more than was captured');
    const refund: SimRefund = { refundId: `pgw_rf_${randomUUID().replace(/-/g, '').slice(0, 20)}`, idempotencyKey: key, ...body, at: clock.nowIso() };
    refunds.set(key, refund);
    res.status(201).json(refund);
  });

  app.get('/_ledger', (req, res) => {
    res.json(ledger(typeof req.query.orderId === 'string' ? req.query.orderId : undefined));
  });

  app.get('/_faults', async (_req, res) => {
    res.json(await faults.get(COMPONENT));
  });
  /** Body: { switch: value } for any of FAULT_KEYS; null removes a switch. */
  app.post('/_faults', async (req, res) => {
    const body = FaultsBody.parse(req.body ?? {});
    await faults.set(COMPONENT, body as Record<string, string | number | boolean>);
    res.json(await faults.get(COMPONENT));
  });

  const release = async () => {
    const due = held;
    held = [];
    return Promise.all(due.map(send));
  };
  app.post('/_release', async (_req, res) => {
    const statuses = await release();
    res.json({ released: statuses.length, statuses });
  });

  const reset = async () => {
    attempts.clear();
    chargeCalls.clear();
    refunds.clear();
    held = [];
    await faults.clear(COMPONENT);
  };
  app.post('/_reset', async (_req, res) => {
    await reset();
    res.json({ ok: true });
  });

  finishApp(app, logger);

  return {
    app,
    reset,
    release,
    ledger,
    sign,
    async idle() {
      while (inflight.size) await Promise.all([...inflight]);
    },
    captures() {
      return [...attempts.values()].flatMap((a) =>
        a.captures.map((c) => ({ attemptId: a.attemptId, orderId: a.orderId, gatewayTxnId: c.gatewayTxnId, amountPaise: c.amountPaise, callbackUrl: a.callbackUrl })),
      );
    },
  };
}
