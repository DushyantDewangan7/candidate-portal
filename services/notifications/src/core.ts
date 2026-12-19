import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { AdmitCardIssuedV2T, ApplicationConfirmed, ResultRevisionDisarmed, ResultRevisionStaged, SelectionChanged } from '@ph/contracts';
import { clock, type Db } from '@ph/platform';
import { attempts, contacts, deptCounters, deptDeliveries, intents, revisions, type Channel, type DeptPayload, type IntentKind } from './schema';

export const SMS_RECEIPT_TIMEOUT_MS = 10 * 60_000;
export const WHATSAPP_RECEIPT_TIMEOUT_MS = 30 * 60_000;
/** Worst case: WhatsApp times out at 30 min, the SMS fallback at 40; 45 leaves room for the queue. */
export const SETTLE_WITHIN_MS = 45 * 60_000;
export const DEPT_RETRY_FOR_MS = 7 * 24 * 3600_000;
const INTENT_BATCH = 5000;

export const rowsOf = <T>(r: unknown): T[] => (r as { rows: T[] }).rows;
export const ids = (list: number[]) => sql`${sql.param(list)}::bigint[]`;
export const revRef = (revisionNo: number) => `rev-${revisionNo}`;

/**
 * The text of each kind of message. Never marks or ranks: results stay behind login or the lookup
 * (roll number + date of birth), so a forwarded or misdelivered SMS reveals nothing.
 */
export function messageText(kind: IntentKind, ref: string, params: Record<string, unknown>): string {
  const n = Number(ref.replace(/^rev-/, ''));
  switch (kind) {
    case 'RESULT':
      return n > 1
        ? `ParikshaHub: a corrected result (revision ${n}) has been published. The reason and any change to your result are on the candidate portal.`
        : 'ParikshaHub: results of the recruitment exam are published. See yours on the candidate portal or the public lookup with your roll number and date of birth.';
    case 'SELECTION':
      return `ParikshaHub: your selection status changed in result revision ${n}. Sign in to the candidate portal for the details.`;
    case 'CARD_REISSUED':
      return `ParikshaHub: your admit card was reissued (version ${params.version}). Report by ${params.reportingTime} at ${params.centreName}. Download the new card from the portal; earlier versions are no longer valid.`;
  }
}

/** Serialises the handlers that touch one revision (staged / disarmed / selection changes). */
async function lockRevision(tx: Db, revisionNo: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`notif-rev-${revisionNo}`}))`);
}

export async function upsertContact(tx: Db, p: ApplicationConfirmed) {
  const row = { candidateId: p.candidateId, name: p.name, phone: p.phone, hasWhatsapp: p.hasWhatsapp, updatedAt: clock.nowIso() };
  await tx.insert(contacts).values(row).onConflictDoUpdate({ target: contacts.candidateId, set: { name: row.name, phone: row.phone, hasWhatsapp: row.hasWhatsapp, updatedAt: row.updatedAt } });
}

/**
 * A staged revision: remember its minute and create one RESULT intent per contact, released at
 * visibleFrom. Bulk insert in keyset batches, ON CONFLICT DO NOTHING (a redelivered or re-staged
 * event adds nothing). A candidate whose selection changed in this revision gets the SELECTION
 * message instead, so they hear once per revision.
 */
export async function stageRevision(tx: Db, p: ResultRevisionStaged, traceId: string): Promise<number> {
  await lockRevision(tx, p.revisionNo);
  const now = clock.nowIso();
  const [rev] = await tx
    .insert(revisions)
    .values({ revisionNo: p.revisionNo, visibleFrom: p.visibleFrom, armed: true, reason: p.reason, stagedAt: now })
    .onConflictDoUpdate({
      target: revisions.revisionNo,
      // Disarm is final: a Disarmed that arrived first (out of order) is not undone by the late Staged.
      set: { visibleFrom: p.visibleFrom, reason: p.reason, stagedAt: now, armed: sql`${revisions.disarmedAt} is null` },
    })
    .returning();
  if (!rev.armed) return 0;
  const ref = revRef(p.revisionNo);
  // SELECTION intents that were waiting for this revision's minute.
  await tx.update(intents).set({ releaseAt: p.visibleFrom }).where(and(eq(intents.revisionNo, p.revisionNo), eq(intents.status, 'PENDING')));
  let after = '';
  let created = 0;
  for (;;) {
    const [r] = rowsOf<{ last: string | null; seen: string; inserted: string }>(
      await tx.execute(sql`
        with batch as (
          select candidate_id from contacts where candidate_id > ${after} order by candidate_id limit ${INTENT_BATCH}
        ), ins as (
          insert into intents (candidate_id, kind, ref, revision_no, params, release_at, status, trace_id, created_at)
          select b.candidate_id, 'RESULT', ${ref}, ${p.revisionNo}::int, '{}'::jsonb, ${p.visibleFrom}::timestamptz, 'PENDING', ${traceId}, ${now}::timestamptz
          from batch b
          where not exists (select 1 from intents s where s.candidate_id = b.candidate_id and s.kind = 'SELECTION' and s.ref = ${ref})
          on conflict (candidate_id, kind, ref) do nothing
          returning 1
        )
        select (select max(candidate_id) from batch) as last, (select count(*) from batch) as seen, (select count(*) from ins) as inserted`),
    );
    created += Number(r.inserted);
    if (Number(r.seen) < INTENT_BATCH || !r.last) break;
    after = r.last;
  }
  return created;
}

/**
 * A disarmed revision sends nothing: its unreleased intents are cancelled, and its pending
 * department deliveries are voided (delivered with no changes, so the department's seq has no gap).
 */
export async function disarmRevision(tx: Db, p: ResultRevisionDisarmed): Promise<number> {
  await lockRevision(tx, p.revisionNo);
  const now = clock.nowIso();
  await tx
    .insert(revisions)
    .values({ revisionNo: p.revisionNo, armed: false, disarmedAt: now, disarmReason: p.reason })
    .onConflictDoUpdate({ target: revisions.revisionNo, set: { armed: false, disarmedAt: now, disarmReason: p.reason } });
  const cancelled = await tx
    .update(intents)
    .set({ status: 'CANCELLED', closedAt: now })
    .where(and(eq(intents.revisionNo, p.revisionNo), eq(intents.status, 'PENDING')))
    .returning({ id: intents.id });
  await tx.execute(sql`
    update dept_deliveries
    set voided = true, payload = payload || jsonb_build_object('changes', '[]'::jsonb, 'voided', true, 'reason', ${p.reason}::text)
    where revision_no = ${p.revisionNo} and status = 'PENDING'`);
  return cancelled.length;
}

/**
 * One department's changes in one revision: the next seq for that department (allocated by the
 * UPDATE … RETURNING on its counter row, whose row lock serialises concurrent allocations until
 * this transaction commits), plus one SELECTION message per affected candidate.
 */
export async function recordSelectionChange(tx: Db, p: SelectionChanged, traceId: string): Promise<number> {
  await lockRevision(tx, p.revisionNo);
  const now = clock.nowIso();
  const [rev] = await tx.select().from(revisions).where(eq(revisions.revisionNo, p.revisionNo));
  const disarmed = !!rev && !rev.armed;
  await tx.insert(deptCounters).values({ departmentId: p.departmentId, lastSeq: 0 }).onConflictDoNothing();
  const [{ seq }] = await tx
    .update(deptCounters)
    .set({ lastSeq: sql`${deptCounters.lastSeq} + 1` })
    .where(eq(deptCounters.departmentId, p.departmentId))
    .returning({ seq: deptCounters.lastSeq });
  const payload: DeptPayload = disarmed
    ? { departmentId: p.departmentId, seq, revisionNo: p.revisionNo, changes: [], voided: true, reason: rev.disarmReason }
    : { departmentId: p.departmentId, seq, revisionNo: p.revisionNo, changes: p.changes };
  await tx.insert(deptDeliveries).values({
    departmentId: p.departmentId, seq, revisionNo: p.revisionNo, payload, voided: disarmed, status: 'PENDING', attempts: 0, nextAttemptAt: now, traceId, createdAt: now,
  });
  if (disarmed || p.changes.length === 0) return seq;
  const ref = revRef(p.revisionNo);
  const candidateIds = [...new Set(p.changes.map((c) => c.candidateId))];
  await tx
    .insert(intents)
    .values(
      p.changes.map((c) => ({
        candidateId: c.candidateId, kind: 'SELECTION' as const, ref, revisionNo: p.revisionNo, params: { from: c.from, to: c.to },
        releaseAt: rev?.visibleFrom ?? null, status: 'PENDING' as const, traceId, createdAt: now,
      })),
    )
    .onConflictDoNothing();
  // Their general RESULT message for this revision is replaced by the SELECTION one.
  await tx
    .update(intents)
    .set({ status: 'CANCELLED', closedAt: now })
    .where(and(eq(intents.kind, 'RESULT'), eq(intents.ref, ref), eq(intents.status, 'PENDING'), inArray(intents.candidateId, candidateIds)));
  return seq;
}

/**
 * A reissued admit card (version > 1) is worth a message: the centre or seat changed. The first
 * issue sends nothing: 9 lakh messages at card release would be noise, and the portal and the
 * hall-ticket download already tell candidates their card is ready.
 */
export async function recordCardIssued(tx: Db, p: AdmitCardIssuedV2T, traceId: string): Promise<boolean> {
  if (p.version <= 1) return false;
  const now = clock.nowIso();
  const existing = await tx
    .select({ id: intents.id, status: intents.status, version: sql<number>`(${intents.params}->>'version')::int` })
    .from(intents)
    .where(and(eq(intents.candidateId, p.candidateId), eq(intents.kind, 'CARD_REISSUED')));
  // Out of order: a newer version already announced makes this one stale.
  if (existing.some((e) => Number(e.version) > p.version)) return false;
  const stale = existing.filter((e) => e.status === 'PENDING' && Number(e.version) < p.version).map((e) => e.id);
  if (stale.length) await tx.update(intents).set({ status: 'CANCELLED', closedAt: now }).where(inArray(intents.id, stale));
  const inserted = await tx
    .insert(intents)
    .values({
      candidateId: p.candidateId, kind: 'CARD_REISSUED', ref: `card-v${p.version}`,
      params: { version: p.version, centreName: p.centreName, reportingTime: p.reportingTime, shiftId: p.shiftId },
      releaseAt: now, status: 'PENDING', traceId, createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: intents.id });
  return inserted.length > 0;
}

/**
 * Moves intents whose every attempt has failed or timed out to their next channel: SMS if not
 * yet tried, else WhatsApp if the contact has it and it was not tried, else EXHAUSTED (the portal
 * shows the result anyway; the caller raises an alert with the count). An intent with an attempt
 * still in flight is left alone. Inserting the fallback relies on UNIQUE(intent_id, channel), so
 * a concurrent second call adds nothing.
 */
export async function fallBack(tx: Db, intentIds: number[]): Promise<{ queued: number; exhausted: number }> {
  if (intentIds.length === 0) return { queued: 0, exhausted: 0 };
  const dead = rowsOf<{ id: string; has_whatsapp: boolean; tried_sms: boolean; tried_wa: boolean }>(
    await tx.execute(sql`
      select i.id, c.has_whatsapp, bool_or(a.channel = 'SMS') as tried_sms, bool_or(a.channel = 'WHATSAPP') as tried_wa
      from intents i
      join contacts c on c.candidate_id = i.candidate_id
      join attempts a on a.intent_id = i.id
      where i.id = any(${ids(intentIds)}) and i.status = 'SENDING'
      group by i.id, c.has_whatsapp
      having bool_and(a.status in ('FAILED', 'TIMED_OUT'))`),
  );
  const now = clock.nowIso();
  const next: { intentId: number; channel: Channel }[] = [];
  const exhausted: number[] = [];
  for (const d of dead) {
    if (!d.tried_sms) next.push({ intentId: Number(d.id), channel: 'SMS' });
    else if (d.has_whatsapp && !d.tried_wa) next.push({ intentId: Number(d.id), channel: 'WHATSAPP' });
    else exhausted.push(Number(d.id));
  }
  let queued = 0;
  if (next.length) {
    const ins = await tx
      .insert(attempts)
      .values(next.map((n) => ({ ...n, status: 'QUEUED' as const, queuedAt: now })))
      .onConflictDoNothing()
      .returning({ id: attempts.id });
    queued = ins.length;
  }
  let gaveUp = 0;
  if (exhausted.length) {
    const upd = await tx
      .update(intents)
      .set({ status: 'EXHAUSTED', closedAt: now })
      .where(and(inArray(intents.id, exhausted), eq(intents.status, 'SENDING')))
      .returning({ id: intents.id });
    gaveUp = upd.length;
  }
  return { queued, exhausted: gaveUp };
}

export type ReceiptOutcome = 'delivered' | 'already' | 'failed' | 'ignored' | 'unknown';

/**
 * A delivery receipt. DELIVERED is accepted from any state, however late (a receipt after the
 * time-out still marks the candidate reached). FAILED counts only while the attempt is SENT and
 * falls back to the other channel at once. `ref` (our attempt id, echoed by the vendor) matches a
 * receipt that beats the worker's write of the vendor message id.
 */
export async function applyReceipt(
  tx: Db,
  channel: Channel,
  r: { vendorMsgId: string; status: 'DELIVERED' | 'FAILED'; ref?: string },
): Promise<{ outcome: ReceiptOutcome; exhausted: number }> {
  const byRef = r.ref && /^\d+$/.test(r.ref) ? and(isNull(attempts.vendorMsgId), eq(attempts.id, Number(r.ref))) : undefined;
  const [a] = await tx
    .select()
    .from(attempts)
    .where(and(eq(attempts.channel, channel), byRef ? or(eq(attempts.vendorMsgId, r.vendorMsgId), byRef) : eq(attempts.vendorMsgId, r.vendorMsgId)))
    .for('update');
  if (!a) return { outcome: 'unknown', exhausted: 0 };
  const now = clock.nowIso();
  if (r.status === 'DELIVERED') {
    if (a.status === 'DELIVERED') return { outcome: 'already', exhausted: 0 };
    await tx.update(attempts).set({ status: 'DELIVERED', deliveredAt: now, vendorMsgId: a.vendorMsgId ?? r.vendorMsgId }).where(eq(attempts.id, a.id));
    await tx
      .update(intents)
      .set({ status: 'DELIVERED', closedAt: now })
      .where(and(eq(intents.id, a.intentId), inArray(intents.status, ['SENDING', 'EXHAUSTED'])));
    return { outcome: 'delivered', exhausted: 0 };
  }
  if (a.status !== 'SENT') return { outcome: 'ignored', exhausted: 0 };
  await tx
    .update(attempts)
    .set({ status: 'FAILED', closedAt: now, lastError: 'vendor reported failure', vendorMsgId: a.vendorMsgId ?? r.vendorMsgId })
    .where(eq(attempts.id, a.id));
  const fb = await fallBack(tx, [a.intentId]);
  return { outcome: 'failed', exhausted: fb.exhausted };
}

/** The exact JSON a department receives for one delivery (push or pull), signed as sent. */
export function deptBody(d: { departmentId: string; seq: number; revisionNo: number; voided: boolean; payload: DeptPayload }, sentAt: string): string {
  return JSON.stringify({
    departmentId: d.departmentId,
    seq: d.seq,
    revisionNo: d.revisionNo,
    changes: d.voided ? [] : d.payload.changes,
    ...(d.voided ? { voided: true, reason: d.payload.reason ?? null } : {}),
    sentAt,
  });
}

/** Released = the department may see it: its revision is armed and live, or it was voided. */
export function isReleased(d: { voided: boolean }, rev: { armed: boolean; visibleFrom: string | Date | null } | null | undefined, now: Date): boolean {
  if (d.voided) return true;
  return !!rev && rev.armed && rev.visibleFrom !== null && new Date(rev.visibleFrom).getTime() <= now.getTime();
}

/** True if a lower seq of the same department is still pending (strict order guard). */
export async function hasEarlierPending(db: Db, departmentId: string, seq: number): Promise<boolean> {
  const r = await db
    .select({ seq: deptDeliveries.seq })
    .from(deptDeliveries)
    .where(and(eq(deptDeliveries.departmentId, departmentId), eq(deptDeliveries.status, 'PENDING'), lt(deptDeliveries.seq, seq)))
    .limit(1);
  return r.length > 0;
}
