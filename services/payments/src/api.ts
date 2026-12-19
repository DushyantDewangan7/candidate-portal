import express, { Router, type Express, type Request } from 'express';
import { and, asc, count, desc, eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertSelfOr, clock, hmacHex, HttpError, requireAuth, safeEqual, type Db } from '@ph/platform';
import { attempts, feeOrders, gatewayTxns, ledger, refunds } from './schema';
import { getOrCreateOrder, payOrder, recordCallback, seedPaid } from './core';
import { pgwSecret, type GatewayClient } from './gateway';
import { SWEEP_AFTER_MS } from './jobs';

export const CALLBACK_PATH = '/gateway/callback';

const OrderBody = z
  .object({ purpose: z.enum(['EXAM_FEE', 'OBJECTION']), ref: z.string().trim().max(100).optional() })
  .superRefine((b, ctx) => {
    if (b.purpose === 'OBJECTION' && !b.ref) ctx.addIssue({ code: 'custom', path: ['ref'], message: 'An objection fee needs ref = the objection id' });
    if (b.purpose === 'EXAM_FEE' && b.ref) ctx.addIssue({ code: 'custom', path: ['ref'], message: 'The exam fee takes no ref' });
  });
const CallbackBody = z.object({
  attemptId: z.string().min(1),
  orderId: z.string().min(1),
  gatewayTxnId: z.string().min(1),
  status: z.string(),
  amountPaise: z.number().int(),
});
const ListQuery = z.object({
  status: z.enum(['CREATED', 'PENDING', 'PAID', 'FAILED']).optional(),
  purpose: z.enum(['EXAM_FEE', 'OBJECTION']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
const SeedBody = z.object({ candidateIds: z.array(z.string().min(1)).max(1_000_000) });

const RAW_BODY = Symbol('rawBody');
const rawBodyOf = (req: Request): string | undefined => (req as unknown as Record<symbol, string | undefined>)[RAW_BODY];

/**
 * The gateway signs the exact bytes it sends, but createApp parses JSON before any route runs.
 * This outer layer reads the callback body as raw bytes first, keeps them for the signature
 * check, and hands the request to the app (whose JSON parser then skips the consumed body).
 */
export function withRawCallbackBody(app: Express): Express {
  const outer = express();
  outer.disable('x-powered-by');
  outer.post(CALLBACK_PATH, express.raw({ type: () => true, limit: '64kb' }), (req, _res, next) => {
    (req as unknown as Record<symbol, string>)[RAW_BODY] = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    next();
  });
  outer.use(app);
  return outer;
}

const num = (v: unknown) => Number(v ?? 0);

export function buildApi(db: Db, gw: GatewayClient): Router {
  const r = Router();

  /** Returns the candidate's order for this purpose (and objection), creating it the first time. */
  r.post('/orders', requireAuth('candidate'), async (req, res) => {
    const body = OrderBody.parse(req.body);
    const { order, created } = await getOrCreateOrder(db, req.user!.candidateId!, body.purpose, body.purpose === 'OBJECTION' ? body.ref! : '');
    res.status(created ? 201 : 200).json(order);
  });

  r.get('/orders/me', requireAuth('candidate'), async (req, res) => {
    const orders = await db.select().from(feeOrders).where(eq(feeOrders.candidateId, req.user!.candidateId!)).orderBy(asc(feeOrders.createdAt));
    res.json({ orders });
  });

  /** Finance view: orders by status (e.g. ?status=PENDING for the exceptions list). */
  r.get('/orders', requireAuth('finance', 'ops'), async (req, res) => {
    const q = ListQuery.parse(req.query);
    const where = and(q.status ? eq(feeOrders.status, q.status) : undefined, q.purpose ? eq(feeOrders.purpose, q.purpose) : undefined);
    const [{ n }] = await db.select({ n: count() }).from(feeOrders).where(where);
    const orders = await db.select().from(feeOrders).where(where).orderBy(desc(feeOrders.createdAt), asc(feeOrders.id)).limit(q.limit).offset(q.offset);
    res.json({ total: n, orders });
  });

  r.get('/orders/:id', requireAuth('candidate', 'finance', 'ops'), async (req, res) => {
    const [order] = await db.select().from(feeOrders).where(eq(feeOrders.id, String(req.params.id)));
    if (!order) throw new HttpError(404, 'not_found', 'No such order');
    assertSelfOr(req.user, order.candidateId, ['finance', 'ops']);
    const tries = await db.select().from(attempts).where(eq(attempts.orderId, order.id)).orderBy(asc(attempts.createdAt));
    res.json({ ...order, attempts: tries });
  });

  /**
   * 200 PAID (also when it was already paid: the gateway is not called), 202 PROCESSING when the
   * gateway has not confirmed yet (a time-out never fails the order), 402 when it declined.
   */
  r.post('/orders/:id/pay', requireAuth('candidate'), async (req, res) => {
    const result = await payOrder(db, gw, String(req.params.id), req.user!.candidateId!);
    if (result.kind === 'paid') {
      res.json({ status: 'PAID', order: result.order });
      return;
    }
    if (result.kind === 'failed') throw new HttpError(402, 'payment_failed', 'The payment did not go through. You can try again.', { order: result.order });
    res.status(202).json({ status: 'PROCESSING', message: 'Waiting for the bank to confirm. Do not pay again; this page will update.', order: result.order });
  });

  /** Gateway callback: no login, but the HMAC of the raw body must match. A hint, not a verdict. */
  r.post(CALLBACK_PATH, async (req, res) => {
    const raw = rawBodyOf(req);
    if (raw === undefined) throw new Error('callback route reached without withRawCallbackBody');
    const signature = req.header('x-pgw-signature') ?? '';
    if (!signature || !safeEqual(hmacHex(pgwSecret(), raw), signature)) throw new HttpError(401, 'bad_signature', 'Signature does not match');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'invalid_json', 'Body is not valid JSON');
    }
    const cb = CallbackBody.parse(parsed);
    const outcome = await recordCallback(db, cb, parsed);
    if (outcome === 'unknown_attempt') throw new HttpError(404, 'unknown_attempt', 'No such payment attempt');
    res.json({ ok: true, outcome });
  });

  /** Finance totals: money in and out by ledger kind, orders and refunds by status, open exceptions. */
  r.get('/ledger/summary', requireAuth('finance', 'ops'), async (_req, res) => {
    const kinds = await db
      .select({ kind: ledger.kind, n: count(), amount: sql<string>`coalesce(sum(${ledger.amountPaise}), 0)::bigint` })
      .from(ledger)
      .groupBy(ledger.kind);
    const byKind = Object.fromEntries(
      ['CHARGE', 'DUPLICATE_CAPTURE', 'DUPLICATE_REFUND', 'OBJECTION_REFUND'].map((k) => {
        const row = kinds.find((x) => x.kind === k);
        return [k, { count: num(row?.n), amountPaise: num(row?.amount) }];
      }),
    ) as Record<string, { count: number; amountPaise: number }>;
    const orders = await db.select({ purpose: feeOrders.purpose, status: feeOrders.status, n: count() }).from(feeOrders).groupBy(feeOrders.purpose, feeOrders.status);
    const refundRows = await db.select({ kind: refunds.kind, status: refunds.status, n: count() }).from(refunds).groupBy(refunds.kind, refunds.status);
    const cutoff = new Date(clock.now().getTime() - SWEEP_AFTER_MS).toISOString();
    const [{ n: stalePending }] = await db.select({ n: count() }).from(attempts).where(and(eq(attempts.status, 'PENDING'), lt(attempts.createdAt, cutoff)));
    const [{ n: unverifiedCallbacks }] = await db.select({ n: count() }).from(gatewayTxns).where(eq(gatewayTxns.status, 'REPORTED'));
    res.json({
      byKind,
      collectedPaise: byKind.CHARGE.amountPaise + byKind.DUPLICATE_CAPTURE.amountPaise,
      refundedPaise: byKind.DUPLICATE_REFUND.amountPaise + byKind.OBJECTION_REFUND.amountPaise,
      netPaise: byKind.CHARGE.amountPaise + byKind.DUPLICATE_CAPTURE.amountPaise - byKind.DUPLICATE_REFUND.amountPaise - byKind.OBJECTION_REFUND.amountPaise,
      orders: orders.map((o) => ({ purpose: o.purpose, status: o.status, count: num(o.n) })),
      refunds: refundRows.map((x) => ({ kind: x.kind, status: x.status, count: num(x.n) })),
      exceptions: { attemptsPendingOver2Min: num(stalePending), unverifiedCallbacks: num(unverifiedCallbacks) },
    });
  });

  /** Demo data: PAID exam-fee orders for these candidates (synthetic gateway ids). Idempotent. */
  r.post('/internal/seed-paid', requireAuth('ops'), async (req, res) => {
    const { candidateIds } = SeedBody.parse(req.body);
    res.json(await seedPaid(db, candidateIds));
  });

  return r;
}
