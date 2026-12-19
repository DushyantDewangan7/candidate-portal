import { Router } from 'express';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clock, departmentSecret, HttpError, raiseAlert, requireAuth, signWebhook, type Db } from '@ph/platform';
import { attempts, deptDeliveries, intents, revisions, type Channel } from './schema';
import { applyReceipt, deptBody, isReleased, rowsOf } from './core';

const Receipt = z.object({
  vendorMsgId: z.string().min(1),
  status: z.enum(['DELIVERED', 'FAILED']),
  at: z.string().optional(),
  /** Our attempt id, echoed back by the vendor. */
  ref: z.string().optional(),
});
const After = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(500) });

async function intentsWithAttempts(db: Db, candidateId: string) {
  const list = await db.select().from(intents).where(eq(intents.candidateId, candidateId)).orderBy(asc(intents.id));
  const tries = list.length ? await db.select().from(attempts).where(inArray(attempts.intentId, list.map((i) => i.id))).orderBy(asc(attempts.id)) : [];
  return list.map((i) => ({
    id: i.id, kind: i.kind, ref: i.ref, revisionNo: i.revisionNo, status: i.status, releaseAt: i.releaseAt, closedAt: i.closedAt,
    attempts: tries
      .filter((a) => a.intentId === i.id)
      .map((a) => ({ channel: a.channel, status: a.status, queuedAt: a.queuedAt, sentAt: a.sentAt, deliveredAt: a.deliveredAt, closedAt: a.closedAt, lastError: a.lastError })),
  }));
}

export function buildApi(db: Db): Router {
  const r = Router();

  /**
   * Vendor delivery receipts. Duplicates are no-ops; late receipts (after the time-out moved the
   * candidate to the other channel) still mark them reached.
   */
  for (const channel of ['SMS', 'WHATSAPP'] as Channel[]) {
    r.post(`/dlr/${channel.toLowerCase()}`, async (req, res) => {
      const body = Receipt.parse(req.body);
      const { outcome, exhausted } = await db.transaction((tx) => applyReceipt(tx, channel, body));
      if (exhausted > 0) await raiseAlert('notifications.exhausted', `${exhausted} notifications reached no channel`, { count: exhausted, channel });
      if (outcome === 'unknown') throw new HttpError(404, 'unknown_message', 'No attempt with that vendor message id');
      res.json({ outcome });
    });
  }

  /** The candidate's own notifications and what happened on each channel. */
  r.get('/notifications/me', requireAuth('candidate'), async (req, res) => {
    res.json({ candidateId: req.user!.candidateId, intents: await intentsWithAttempts(db, req.user!.candidateId!) });
  });

  r.get('/notifications/stats', requireAuth('ops', 'controller', 'helpdesk'), async (_req, res) => {
    const byIntent = rowsOf<{ kind: string; status: string; n: string }>(await db.execute(sql`select kind, status, count(*) as n from intents group by kind, status order by kind, status`));
    const byAttempt = rowsOf<{ channel: string; status: string; n: string }>(await db.execute(sql`select channel, status, count(*) as n from attempts group by channel, status order by channel, status`));
    const byDept = rowsOf<{ status: string; gave_up: boolean; n: string }>(
      await db.execute(sql`select status, gave_up_at is not null as gave_up, count(*) as n from dept_deliveries group by 1, 2 order by 1, 2`),
    );
    res.json({
      at: clock.nowIso(),
      intents: byIntent.map((x) => ({ kind: x.kind, status: x.status, count: Number(x.n) })),
      attempts: byAttempt.map((x) => ({ channel: x.channel, status: x.status, count: Number(x.n) })),
      departmentDeliveries: byDept.map((x) => ({ status: x.status, gaveUp: x.gave_up, count: Number(x.n) })),
    });
  });

  /** Helpdesk: "did candidate X get the message?" */
  r.get('/notifications/:candidateId', requireAuth('helpdesk', 'ops', 'controller'), async (req, res) => {
    res.json({ candidateId: req.params.candidateId, intents: await intentsWithAttempts(db, String(req.params.candidateId)) });
  });

  /**
   * Department pull feed: its own deliveries after `after`, signed exactly like the webhook, for
   * catching up after downtime. Only released ones (the revision is live, or voided), and it stops
   * at the first unreleased seq so the feed never has a gap.
   */
  r.get('/departments/me/events', requireAuth('department'), async (req, res) => {
    const departmentId = req.user!.departmentId;
    if (!departmentId) throw new HttpError(403, 'forbidden', 'Token has no department');
    const { after, limit } = After.parse(req.query);
    const rows = await db
      .select({ d: deptDeliveries, armed: revisions.armed, visibleFrom: revisions.visibleFrom })
      .from(deptDeliveries)
      .leftJoin(revisions, eq(revisions.revisionNo, deptDeliveries.revisionNo))
      .where(and(eq(deptDeliveries.departmentId, departmentId), gt(deptDeliveries.seq, after)))
      .orderBy(asc(deptDeliveries.seq))
      .limit(limit);
    const now = clock.now();
    const events = [];
    for (const row of rows) {
      if (!isReleased(row.d, row.armed === null ? null : { armed: row.armed, visibleFrom: row.visibleFrom }, now)) break;
      const body = deptBody(row.d, now.toISOString());
      events.push({
        seq: row.d.seq, revisionNo: row.d.revisionNo, pushStatus: row.d.status, body,
        signature: signWebhook(departmentSecret(departmentId), body, Math.floor(now.getTime() / 1000)),
      });
    }
    res.json({ departmentId, events, nextAfter: events.length ? events[events.length - 1].seq : after });
  });

  /** Delivery log for one department (ops, controller). */
  r.get('/departments/:id/deliveries', requireAuth('ops', 'controller'), async (req, res) => {
    const rows = await db
      .select({
        seq: deptDeliveries.seq, revisionNo: deptDeliveries.revisionNo, status: deptDeliveries.status, voided: deptDeliveries.voided,
        attempts: deptDeliveries.attempts, nextAttemptAt: deptDeliveries.nextAttemptAt, firstAttemptAt: deptDeliveries.firstAttemptAt,
        deliveredAt: deptDeliveries.deliveredAt, lastError: deptDeliveries.lastError, gaveUpAt: deptDeliveries.gaveUpAt,
        changes: sql<number>`jsonb_array_length(${deptDeliveries.payload}->'changes')`,
      })
      .from(deptDeliveries)
      .where(eq(deptDeliveries.departmentId, String(req.params.id)))
      .orderBy(asc(deptDeliveries.seq));
    res.json({ departmentId: req.params.id, deliveries: rows });
  });

  /** Resume pushing to a department that was given up on after 7 days (it is back). */
  r.post('/departments/:id/resume', requireAuth('ops'), async (req, res) => {
    const now = clock.nowIso();
    const rows = await db
      .update(deptDeliveries)
      .set({ gaveUpAt: null, attempts: 0, firstAttemptAt: null, nextAttemptAt: now })
      .where(and(eq(deptDeliveries.departmentId, String(req.params.id)), eq(deptDeliveries.status, 'PENDING')))
      .returning({ seq: deptDeliveries.seq });
    res.json({ departmentId: req.params.id, resumed: rows.length });
  });

  return r;
}
