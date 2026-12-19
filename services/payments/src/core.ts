import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, inArray, ne, notInArray } from 'drizzle-orm';
import type { ObjectionsDecided } from '@ph/contracts';
import { appendEvent, clock, createLogger, faults, HttpError, type Db } from '@ph/platform';
import { attempts, feeOrders, gatewayTxns, ledger, refunds, type OrderStatus, type Purpose } from './schema';
import type { GatewayClient, StatusAnswer } from './gateway';
import { enqueueReconcile, enqueueRefund } from './queues';

const log = createLogger('payments');

export const FEE_PAISE: Record<Purpose, number> = { EXAM_FEE: 50_000, OBJECTION: 10_000 };
/** The most one applicant may be charged for the exam, net of refunds (invariant I1). */
export const EXAM_FEE_PAISE = FEE_PAISE.EXAM_FEE;
/** An attempt the gateway has never heard of is given up only after this long (the request may still be in flight). */
export const UNKNOWN_ATTEMPT_GRACE_MS = 30_000;

export type Order = typeof feeOrders.$inferSelect;
type Attempt = typeof attempts.$inferSelect;

/** Returns the candidate's order for (purpose, ref), creating it the first time. */
export async function getOrCreateOrder(db: Db, candidateId: string, purpose: Purpose, ref: string): Promise<{ order: Order; created: boolean }> {
  const inserted: Order[] = await db
    .insert(feeOrders)
    .values({ id: randomUUID(), candidateId, purpose, ref, amountPaise: FEE_PAISE[purpose], status: 'CREATED', createdAt: clock.nowIso() })
    .onConflictDoNothing({ target: [feeOrders.candidateId, feeOrders.purpose, feeOrders.ref] })
    .returning();
  if (inserted[0]) return { order: inserted[0], created: true };
  const [order] = await db
    .select()
    .from(feeOrders)
    .where(and(eq(feeOrders.candidateId, candidateId), eq(feeOrders.purpose, purpose), eq(feeOrders.ref, ref)));
  return { order, created: false };
}

/** `checkoutUrl`: on a hosted-checkout gateway, where the candidate finishes paying this attempt. */
export type PayResult = { kind: 'paid' | 'processing' | 'failed'; order: Order; checkoutUrl?: string | null };

const kindOf = (s: OrderStatus): PayResult['kind'] => (s === 'PAID' ? 'paid' : s === 'FAILED' ? 'failed' : 'processing');

/**
 * Pays an order. A paid order is never sent to the gateway again. While an earlier attempt is
 * unresolved (e.g. the gateway timed out) a retry first asks the gateway about that attempt and
 * only charges again once it is known to have failed, so "pay again after a time-out" does not
 * take the money twice. The order row lock makes two simultaneous clicks start one attempt.
 */
export async function payOrder(db: Db, gw: GatewayClient, orderId: string, candidateId: string): Promise<PayResult> {
  for (let round = 0; ; round++) {
    const step = await db.transaction(async (tx) => {
      const [o]: Order[] = await tx.select().from(feeOrders).where(eq(feeOrders.id, orderId)).for('update');
      if (!o) throw new HttpError(404, 'not_found', 'No such order');
      if (o.candidateId !== candidateId) throw new HttpError(403, 'forbidden', 'This order belongs to someone else');
      if (o.status === 'PAID') return { kind: 'paid' as const, order: o };
      const open = await tx
        .select({ id: attempts.id, checkoutUrl: attempts.checkoutUrl })
        .from(attempts)
        .where(and(eq(attempts.orderId, orderId), eq(attempts.status, 'PENDING')));
      if (open.length) return { kind: 'in-flight' as const, order: o, checkoutUrl: open[0].checkoutUrl };
      const attemptId = randomUUID();
      await tx.insert(attempts).values({ id: attemptId, orderId, status: 'PENDING', createdAt: clock.nowIso() });
      const [updated]: Order[] = await tx.update(feeOrders).set({ status: 'PENDING' }).where(eq(feeOrders.id, orderId)).returning();
      return { kind: 'new' as const, order: updated, attemptId };
    });

    if (step.kind === 'paid') return { kind: 'paid', order: step.order };
    if (step.kind === 'in-flight') {
      // Hosted checkout: the open attempt is the candidate's page to finish paying on, not a
      // reason to open another.
      if (round > 0) return { kind: 'processing', order: step.order, checkoutUrl: step.checkoutUrl };
      await reconcileQuietly(db, gw, orderId);
      continue;
    }

    try {
      const answer = await gw.charge({
        attemptId: step.attemptId, orderId, amountPaise: step.order.amountPaise, purpose: step.order.purpose, candidateId: step.order.candidateId,
      });
      if (answer.gatewayRef || answer.checkoutUrl) {
        await db.update(attempts).set({ gatewayRef: answer.gatewayRef ?? null, checkoutUrl: answer.checkoutUrl ?? null }).where(eq(attempts.id, step.attemptId));
      }
      if (answer.checkoutUrl) {
        // Nothing is charged until the candidate pays on the gateway's page; the sweep and the
        // candidate's return to the fee page ask the gateway, and its webhook (if any) hints.
        await enqueueReconcile(orderId, { delayMs: 60_000 }).catch(() => {});
        return { kind: 'processing', order: step.order, checkoutUrl: answer.checkoutUrl };
      }
      if (gw.name === 'dodo' && answer.status === 'FAILED') {
        // Dodo refused to open a checkout session: no page exists, so nothing can be charged on
        // this attempt. (The simulator's FAILED is only a hint; its status query decides.)
        await db.update(attempts).set({ status: 'FAILED', resolvedAt: clock.nowIso() }).where(and(eq(attempts.id, step.attemptId), eq(attempts.status, 'PENDING')));
      }
    } catch (err) {
      // No answer is not a "no": the gateway may have charged. Leave the order PENDING and let the
      // status query decide.
      log.warn({ orderId, attemptId: step.attemptId, err: (err as Error).message }, 'charge outcome unknown; will reconcile');
      await enqueueReconcile(orderId, { delayMs: 10_000 }).catch(() => {});
      return { kind: 'processing', order: step.order };
    }
    // The gateway's answer is a hint; the status query is what settles the order.
    await reconcileQuietly(db, gw, orderId);
    const [now]: Order[] = await db.select().from(feeOrders).where(eq(feeOrders.id, orderId));
    if (now.status === 'PENDING') await enqueueReconcile(orderId, { delayMs: 5_000 }).catch(() => {});
    return { kind: kindOf(now.status), order: now };
  }
}

async function reconcileQuietly(db: Db, gw: GatewayClient, orderId: string): Promise<void> {
  try {
    await reconcileOrder(db, gw, orderId);
  } catch (err) {
    log.warn({ orderId, err: (err as Error).message }, 'inline reconcile failed; the worker will retry');
  }
}

export interface GatewayCallback {
  attemptId: string;
  orderId: string;
  gatewayTxnId: string;
  status: string;
  amountPaise: number;
}

/**
 * Stores a (signature-checked) callback as a hint and asks for a reconcile. The gateway
 * transaction id is the primary key, so the same callback delivered twice, at once or an hour
 * apart, inserts nothing the second time.
 */
export async function recordCallback(db: Db, cb: GatewayCallback, raw: unknown): Promise<'stored' | 'duplicate' | 'unknown_attempt'> {
  const [att]: Attempt[] = await db.select().from(attempts).where(eq(attempts.id, cb.attemptId));
  if (!att || att.orderId !== cb.orderId) return 'unknown_attempt';
  const inserted = await db
    .insert(gatewayTxns)
    .values({
      gatewayTxnId: cb.gatewayTxnId,
      orderId: att.orderId,
      attemptId: att.id,
      status: 'REPORTED',
      amountPaise: cb.amountPaise,
      source: 'callback',
      raw: raw as object,
      receivedAt: clock.nowIso(),
    })
    .onConflictDoNothing()
    .returning({ id: gatewayTxns.gatewayTxnId });
  if (!inserted.length) {
    log.info({ orderId: cb.orderId, gatewayTxnId: cb.gatewayTxnId }, 'repeated gateway callback; nothing to do');
    return 'duplicate';
  }
  // If this enqueue is lost the sweep finds the REPORTED row; the callback is already stored.
  await enqueueReconcile(att.orderId, { jobId: `cb-${cb.gatewayTxnId}` }).catch((err) =>
    log.warn({ orderId: att.orderId, err: (err as Error).message }, 'could not enqueue reconcile; the sweep will'),
  );
  return 'stored';
}

export interface ReconcileResult {
  status: OrderStatus | 'MISSING';
  /** This call moved the order to PAID. */
  settled: boolean;
  /** Attempts the gateway still calls PENDING: worth asking again later. */
  pendingAttempts: number;
  newRefunds: string[];
}

/**
 * Settlement rule (C14). Asks the gateway for the status of every unresolved attempt, and of any
 * attempt a callback mentioned, then in ONE transaction, under the order's row lock:
 *  - records the captures the gateway lists (CONFIRMED) and rejects reported ones it does not;
 *  - PENDING → PAID with one ledger CHARGE and the FeePaid / ObjectionFeePaid event, if any
 *    capture is confirmed;
 *  - every other confirmed capture of a PAID order is a DUPLICATE_CAPTURE with an automatic
 *    refund, so the applicant is charged once net;
 *  - an order whose attempts all failed becomes FAILED.
 * Safe to run any number of times, concurrently: the conditional update, the row lock and the
 * ledger's unique indexes each stop a second charge.
 */
export async function reconcileOrder(db: Db, gw: GatewayClient, orderId: string): Promise<ReconcileResult> {
  const [order]: Order[] = await db.select().from(feeOrders).where(eq(feeOrders.id, orderId));
  if (!order) return { status: 'MISSING', settled: false, pendingAttempts: 0, newRefunds: [] };
  const atts: Attempt[] = await db.select().from(attempts).where(eq(attempts.orderId, orderId));
  const hinted = new Set(
    (
      await db
        .select({ attemptId: gatewayTxns.attemptId })
        .from(gatewayTxns)
        .where(and(eq(gatewayTxns.orderId, orderId), eq(gatewayTxns.status, 'REPORTED')))
    ).map((r) => r.attemptId),
  );
  const answers: { attempt: Attempt; answer: StatusAnswer }[] = [];
  for (const attempt of atts) {
    if (attempt.status !== 'PENDING' && !hinted.has(attempt.id)) continue;
    answers.push({ attempt, answer: await gw.status(attempt.id, attempt.gatewayRef) });
  }

  const newRefunds: string[] = [];
  const result = await db.transaction(async (tx) => {
    const nowIso = clock.nowIso();
    for (const { attempt, answer } of answers) {
      if (answer.status === 'SUCCESS') {
        for (const c of answer.captures) {
          await tx
            .insert(gatewayTxns)
            .values({
              gatewayTxnId: c.gatewayTxnId, orderId, attemptId: attempt.id, status: 'CONFIRMED', amountPaise: c.amountPaise,
              source: 'status', raw: answer as object, receivedAt: nowIso, confirmedAt: nowIso,
            })
            .onConflictDoUpdate({
              target: gatewayTxns.gatewayTxnId,
              set: { status: 'CONFIRMED', amountPaise: c.amountPaise, confirmedAt: nowIso },
              setWhere: ne(gatewayTxns.status, 'CONFIRMED'),
            });
        }
        const listed = answer.captures.map((c) => c.gatewayTxnId);
        await tx
          .update(gatewayTxns)
          .set({ status: 'REJECTED' })
          .where(
            and(
              eq(gatewayTxns.attemptId, attempt.id),
              eq(gatewayTxns.status, 'REPORTED'),
              ...(listed.length ? [notInArray(gatewayTxns.gatewayTxnId, listed)] : []),
            ),
          );
        await tx.update(attempts).set({ status: 'SUCCESS', resolvedAt: nowIso }).where(and(eq(attempts.id, attempt.id), ne(attempts.status, 'SUCCESS')));
      } else if (
        answer.status === 'FAILED' ||
        (answer.status === 'UNKNOWN' && clock.now().getTime() - new Date(attempt.createdAt).getTime() > UNKNOWN_ATTEMPT_GRACE_MS)
      ) {
        await tx.update(attempts).set({ status: 'FAILED', resolvedAt: nowIso }).where(and(eq(attempts.id, attempt.id), eq(attempts.status, 'PENDING')));
        await tx.update(gatewayTxns).set({ status: 'REJECTED' }).where(and(eq(gatewayTxns.attemptId, attempt.id), eq(gatewayTxns.status, 'REPORTED')));
      }
      // PENDING (or UNKNOWN while young): ask again later.
    }

    // Decide under the order lock, reading captures after it, so concurrent reconcilers agree.
    const [locked]: Order[] = await tx.select().from(feeOrders).where(eq(feeOrders.id, orderId)).for('update');
    const confirmed = await tx
      .select()
      .from(gatewayTxns)
      .where(and(eq(gatewayTxns.orderId, orderId), eq(gatewayTxns.status, 'CONFIRMED')))
      .orderBy(asc(gatewayTxns.receivedAt), asc(gatewayTxns.gatewayTxnId));
    let status = locked.status;
    let settled = false;

    if (status !== 'PAID' && confirmed.length) {
      const first = confirmed[0];
      const [paid]: Order[] = await tx
        .update(feeOrders)
        .set({ status: 'PAID', paidAt: nowIso })
        .where(and(eq(feeOrders.id, orderId), ne(feeOrders.status, 'PAID')))
        .returning();
      if (paid) {
        await tx.insert(ledger).values({ orderId, kind: 'CHARGE', gatewayTxnId: first.gatewayTxnId, amountPaise: first.amountPaise ?? paid.amountPaise, at: nowIso });
        await announcePaid(tx, paid, first.gatewayTxnId, first.amountPaise ?? paid.amountPaise);
        status = 'PAID';
        settled = true;
      }
    }

    if (status === 'PAID') {
      const [charge] = await tx.select().from(ledger).where(and(eq(ledger.orderId, orderId), eq(ledger.kind, 'CHARGE')));
      for (const c of confirmed) {
        if (!charge || c.gatewayTxnId === charge.gatewayTxnId) continue;
        const amountPaise = c.amountPaise ?? locked.amountPaise;
        const dup = await tx
          .insert(ledger)
          .values({ orderId, kind: 'DUPLICATE_CAPTURE', gatewayTxnId: c.gatewayTxnId, amountPaise, at: nowIso })
          .onConflictDoNothing()
          .returning({ id: ledger.id });
        if (!dup.length) continue;
        log.warn({ orderId, gatewayTxnId: c.gatewayTxnId }, 'duplicate capture; refunding it');
        const rf = await tx
          .insert(refunds)
          .values({
            id: randomUUID(), kind: 'DUPLICATE', capturedTxnId: c.gatewayTxnId, idempotencyKey: `dup:${c.gatewayTxnId}`,
            candidateId: locked.candidateId, orderId, amountPaise, status: 'PENDING', createdAt: nowIso,
          })
          .onConflictDoNothing()
          .returning({ id: refunds.id });
        newRefunds.push(...rf.map((r) => r.id));
      }
    } else if (status === 'PENDING') {
      const [{ n: open }] = await tx.select({ n: count() }).from(attempts).where(and(eq(attempts.orderId, orderId), ne(attempts.status, 'FAILED')));
      if (atts.length > 0 && open === 0) {
        const failed = await tx
          .update(feeOrders)
          .set({ status: 'FAILED' })
          .where(and(eq(feeOrders.id, orderId), eq(feeOrders.status, 'PENDING')))
          .returning({ id: feeOrders.id });
        if (failed.length) status = 'FAILED';
      }
    }
    const [{ n: pendingAttempts }] = await tx.select({ n: count() }).from(attempts).where(and(eq(attempts.orderId, orderId), eq(attempts.status, 'PENDING')));
    return { status, settled, pendingAttempts };
  });

  for (const id of newRefunds) await enqueueRefund(id).catch(() => {});
  return { ...result, newRefunds };
}

async function announcePaid(tx: Db, order: Order, gatewayTxnId: string, amountPaise: number): Promise<void> {
  if (order.purpose === 'EXAM_FEE') {
    await appendEvent(tx, {
      type: 'FeePaid',
      aggregateId: `order:${order.id}`,
      payload: { candidateId: order.candidateId, orderId: order.id, amountPaise, gatewayTxnId },
    });
  } else {
    await appendEvent(tx, {
      type: 'ObjectionFeePaid',
      aggregateId: `objection:${order.ref}`,
      aggregateVersion: 1,
      payload: { objectionId: order.ref, candidateId: order.candidateId, orderId: order.id },
    });
  }
}

/**
 * Records one refund intent per upheld objection that has a paid objection order.
 * UNIQUE(objection_id) makes a repeated or re-sent decision insert nothing. Returns new refund ids.
 */
export async function scheduleObjectionRefunds(tx: Db, decisions: ObjectionsDecided['decisions']): Promise<string[]> {
  const upheld = [...new Map(decisions.filter((d) => d.upheld).map((d) => [d.objectionId, d])).values()];
  const created: string[] = [];
  for (let off = 0; off < upheld.length; off += 1000) {
    const chunk = upheld.slice(off, off + 1000);
    const paid: Order[] = await tx
      .select()
      .from(feeOrders)
      .where(and(eq(feeOrders.purpose, 'OBJECTION'), eq(feeOrders.status, 'PAID'), inArray(feeOrders.ref, chunk.map((d) => d.objectionId))));
    const byKey = new Map(paid.map((o) => [`${o.candidateId}|${o.ref}`, o]));
    const nowIso = clock.nowIso();
    const rows: (typeof refunds.$inferInsert)[] = [];
    for (const d of chunk) {
      const o = byKey.get(`${d.candidateId}|${d.objectionId}`);
      if (!o) {
        log.warn({ objectionId: d.objectionId, candidateId: d.candidateId }, 'upheld objection has no paid objection order; nothing to refund');
        continue;
      }
      rows.push({
        id: randomUUID(), kind: 'OBJECTION', objectionId: d.objectionId, idempotencyKey: `refund:${d.objectionId}`,
        candidateId: d.candidateId, orderId: o.id, amountPaise: o.amountPaise, status: 'PENDING', createdAt: nowIso,
      });
    }
    if (rows.length) {
      const inserted = await tx.insert(refunds).values(rows).onConflictDoNothing().returning({ id: refunds.id });
      created.push(...inserted.map((r) => r.id));
    }
  }
  return created;
}

/**
 * Pays out one refund. The gateway call carries the refund's idempotency key, so if we crash after
 * the gateway refunded but before the update below, the retry gets the same refund back instead
 * of a second one. PENDING → DONE, the ledger row and RefundIssued commit together.
 */
export async function processRefund(db: Db, gw: GatewayClient, refundId: string): Promise<'done' | 'already' | 'missing'> {
  const [rf] = await db.select().from(refunds).where(eq(refunds.id, refundId));
  if (!rf) return 'missing';
  if (rf.status === 'DONE') return 'already';
  const [charge] = await db.select({ txn: ledger.gatewayTxnId }).from(ledger).where(and(eq(ledger.orderId, rf.orderId), eq(ledger.kind, 'CHARGE')));
  const answer = await gw.refund(
    {
      orderId: rf.orderId,
      amountPaise: rf.amountPaise,
      ...(rf.capturedTxnId ? { gatewayTxnId: rf.capturedTxnId } : {}),
      ...(charge?.txn ? { chargeTxnId: charge.txn } : {}),
    },
    rf.idempotencyKey,
  );
  // Fault switch `crashAfter` on payments-worker kills the process exactly here, between the
  // gateway refund and our update: the redelivered job must not refund twice.
  await faults.tick('payments-worker');
  return db.transaction(async (tx) => {
    const nowIso = clock.nowIso();
    const [done] = await tx
      .update(refunds)
      .set({ status: 'DONE', gatewayRefundId: answer.refundId, doneAt: nowIso })
      .where(and(eq(refunds.id, refundId), eq(refunds.status, 'PENDING')))
      .returning();
    if (!done) return 'already' as const;
    if (done.kind === 'OBJECTION') {
      await tx.insert(ledger).values({ orderId: done.orderId, kind: 'OBJECTION_REFUND', gatewayTxnId: answer.refundId, amountPaise: done.amountPaise, at: nowIso });
      await appendEvent(tx, {
        type: 'RefundIssued',
        aggregateId: `objection:${done.objectionId}`,
        aggregateVersion: 2,
        payload: { objectionId: done.objectionId!, candidateId: done.candidateId, refundId: answer.refundId, amountPaise: done.amountPaise },
      });
    } else {
      await tx.insert(ledger).values({ orderId: done.orderId, kind: 'DUPLICATE_REFUND', gatewayTxnId: done.capturedTxnId!, amountPaise: done.amountPaise, at: nowIso });
    }
    return 'done' as const;
  });
}

/**
 * Demo data: PAID exam-fee orders with synthetic gateway transactions, a CHARGE each and FeePaid,
 * in batches of 1000. Candidates that already have an exam-fee order are left alone, so it is
 * safe to run again.
 */
export async function seedPaid(db: Db, candidateIds: string[]): Promise<{ created: number; existing: number }> {
  const ids = [...new Set(candidateIds)];
  let created = 0;
  for (let off = 0; off < ids.length; off += 1000) {
    const chunk = ids.slice(off, off + 1000);
    created += await db.transaction(async (tx) => {
      const nowIso = clock.nowIso();
      const amountPaise = FEE_PAISE.EXAM_FEE;
      const inserted: Order[] = await tx
        .insert(feeOrders)
        .values(chunk.map((candidateId) => ({ id: `seed-${candidateId}`, candidateId, purpose: 'EXAM_FEE' as const, ref: '', amountPaise, status: 'PAID' as const, createdAt: nowIso, paidAt: nowIso })))
        .onConflictDoNothing()
        .returning();
      if (!inserted.length) return 0;
      const txnOf = (o: Order) => `seed_txn_${o.candidateId}`;
      await tx.insert(attempts).values(inserted.map((o) => ({ id: `seed-att-${o.candidateId}`, orderId: o.id, status: 'SUCCESS' as const, createdAt: nowIso, resolvedAt: nowIso })));
      await tx.insert(gatewayTxns).values(
        inserted.map((o) => ({
          gatewayTxnId: txnOf(o), orderId: o.id, attemptId: `seed-att-${o.candidateId}`, status: 'CONFIRMED' as const, amountPaise,
          source: 'seed' as const, raw: { seed: true }, receivedAt: nowIso, confirmedAt: nowIso,
        })),
      );
      await tx.insert(ledger).values(inserted.map((o) => ({ orderId: o.id, kind: 'CHARGE' as const, gatewayTxnId: txnOf(o), amountPaise, at: nowIso })));
      for (const o of inserted) await announcePaid(tx, o, txnOf(o), amountPaise);
      return inserted.length;
    });
  }
  return { created, existing: ids.length - created };
}
