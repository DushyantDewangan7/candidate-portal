import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { scoreSheet, stableStringify, type AnswerKeyEntry } from '@ph/domain';
import { appendEvent, clock, type Db } from '@ph/platform';
import { answerKeys, objections, sheetScores, sheets, type SheetStatus } from './schema';
import { createRun } from './saga';

export const QUESTIONS = 150;
/** Decisions per ObjectionsDecided event, so 12 000 objections do not travel as one huge payload. */
const DECISIONS_PER_EVENT = 1000;

export type KeyRow = typeof answerKeys.$inferSelect;
type SheetRow = typeof sheets.$inferSelect;

/** Raw rows of a SQL query (drizzle's node-postgres execute returns a pg QueryResult). */
export async function rowsOf<T>(tx: Db, query: ReturnType<typeof sql>): Promise<T[]> {
  return ((await tx.execute(query)) as any).rows as T[];
}

/**
 * Advisory locks, held until the transaction ends. Lock order is always publication → shift,
 * so they cannot deadlock.
 * - publication: taken SHARED by everything that changes scoring inputs (sheets, keys) and
 *   EXCLUSIVE by normalisation, staging, the publication scheduler and the merit rebuild, so a
 *   revision is never computed while an input is half-changed.
 * - shift:<id>: serialises key publication with sheet scoring and objection payment for one shift,
 *   so a sheet is either in the new key's rescoring run or scored on the new key by its handler.
 */
export async function lockPublication(tx: Db, mode: 'shared' | 'exclusive'): Promise<void> {
  if (mode === 'shared') await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext('scoring:publication'))`);
  else await tx.execute(sql`select pg_advisory_xact_lock(hashtext('scoring:publication'))`);
}
export async function lockShift(tx: Db, shiftId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`scoring:shift:${shiftId}`}))`);
}

export function validResponses(responses: string): boolean {
  return responses.length === QUESTIONS && /^[ABCD*-]+$/.test(responses);
}

/** Canonical form of a key: entries sorted by question, options de-duplicated and sorted. */
export function canonicalEntries(entries: AnswerKeyEntry[]): AnswerKeyEntry[] {
  return [...entries]
    .sort((a, b) => a.q - b.q)
    .map((e) => ({ q: e.q, correct: e.dropped ? [] : [...new Set(e.correct)].sort(), dropped: e.dropped }));
}

/** C13: did the key's verdict on one question change? (Different accepted options, or dropped.) */
export function entryChanged(a: AnswerKeyEntry | undefined, b: AnswerKeyEntry | undefined): boolean {
  if (!a || !b) return true;
  if (a.dropped !== b.dropped) return true;
  if (a.dropped) return false;
  const x = [...new Set(a.correct)].sort();
  const y = [...new Set(b.correct)].sort();
  return x.length !== y.length || x.some((v, i) => v !== y[i]);
}

export async function latestKey(tx: Db, shiftId: string): Promise<KeyRow | undefined> {
  const [k] = await tx.select().from(answerKeys).where(eq(answerKeys.shiftId, shiftId)).orderBy(desc(answerKeys.version)).limit(1);
  return k;
}

/** Scores one ACTIVE sheet on its shift's latest key, if there is one. Idempotent. */
export async function scoreOnLatestKey(tx: Db, sheet: Pick<SheetRow, 'sheetId' | 'shiftId' | 'responses'>): Promise<boolean> {
  if (!sheet.shiftId || !sheet.responses) return false;
  const key = await latestKey(tx, sheet.shiftId);
  if (!key) return false;
  const s = scoreSheet(sheet.responses, key.entries);
  await tx
    .insert(sheetScores)
    .values({ sheetId: sheet.sheetId, keyVersionId: key.id, ...s, scoredBy: 'CAPTURE', scoredAt: clock.nowIso() })
    .onConflictDoNothing();
  return true;
}

export interface CapturedSheet {
  sheetId: string;
  serial: string;
  candidateId: string;
  shiftId: string;
  responses: string;
  imageKey: string;
  sha256: string;
  source: 'MACHINE' | 'MANUAL';
}

/**
 * SheetCaptured: store the sheet and, if it is ACTIVE and its shift has a key, score it now
 * (C9: per-sheet scoring never waits). FLAGGED is sticky: an excluded sheet stays excluded.
 * A capture with unreadable responses goes to REVIEW rather than failing a rescoring chunk later.
 */
export async function applySheetCaptured(tx: Db, p: CapturedSheet, aggregateVersion: number): Promise<'stale' | SheetStatus> {
  await lockPublication(tx, 'shared');
  await lockShift(tx, p.shiftId);
  const [existing] = await tx.select().from(sheets).where(eq(sheets.sheetId, p.sheetId)).for('update');
  if (existing && aggregateVersion < existing.aggVersion) return 'stale';
  const readable = validResponses(p.responses);
  const status: SheetStatus = existing?.status === 'FLAGGED' ? 'FLAGGED' : readable ? 'ACTIVE' : 'REVIEW';
  const flagReason = status === 'FLAGGED' ? existing!.flagReason : readable ? null : 'INVALID_RESPONSES';
  const row = {
    sheetId: p.sheetId, serial: p.serial, candidateId: p.candidateId, shiftId: p.shiftId, responses: p.responses,
    imageKey: p.imageKey, sha256: p.sha256, source: p.source, status, flagReason,
    aggVersion: Math.max(aggregateVersion, existing?.aggVersion ?? 1), updatedAt: clock.nowIso(),
  };
  if (existing) await tx.update(sheets).set(row).where(eq(sheets.sheetId, p.sheetId));
  else await tx.insert(sheets).values(row);
  // Different responses for the same sheet (a manual re-read): scores of the old reading are void.
  if (existing?.responses && existing.responses !== p.responses) await tx.delete(sheetScores).where(eq(sheetScores.sheetId, p.sheetId));
  if (status === 'ACTIVE') await scoreOnLatestKey(tx, row);
  return status;
}

/**
 * SheetFlagged: NEEDS_REVIEW → REVIEW (blocks normalisation until a human resolves it);
 * ABSENT_WITH_SHEET / CORRUPT / CONFLICT → FLAGGED (never scored). A review flag never undoes a
 * manual capture (that capture is the review's outcome) or an exclusion.
 */
export async function applySheetFlagged(
  tx: Db,
  p: { sheetId: string; candidateId: string; reason: 'ABSENT_WITH_SHEET' | 'CONFLICT' | 'CORRUPT' | 'NEEDS_REVIEW' },
  aggregateVersion: number,
): Promise<'stale' | 'ignored' | SheetStatus> {
  await lockPublication(tx, 'shared');
  const [existing] = await tx.select().from(sheets).where(eq(sheets.sheetId, p.sheetId)).for('update');
  if (existing && aggregateVersion < existing.aggVersion) return 'stale';
  let status: SheetStatus;
  if (p.reason === 'NEEDS_REVIEW') {
    if (existing?.status === 'FLAGGED') return 'ignored';
    if (existing?.status === 'ACTIVE' && existing.source === 'MANUAL') return 'ignored';
    status = 'REVIEW';
  } else status = 'FLAGGED';
  const aggVersion = Math.max(aggregateVersion, existing?.aggVersion ?? 1);
  if (existing) {
    await tx.update(sheets).set({ status, flagReason: p.reason, aggVersion, updatedAt: clock.nowIso() }).where(eq(sheets.sheetId, p.sheetId));
  } else {
    await tx.insert(sheets).values({ sheetId: p.sheetId, candidateId: p.candidateId, status, flagReason: p.reason, aggVersion, updatedAt: clock.nowIso() });
  }
  return status;
}

/**
 * Publishes a key version and, in the same transaction, starts its rescoring run and (for FINAL)
 * decides every paid objection of the shift. Re-posting the latest key unchanged is a no-op, so a
 * double-submitted publish creates no second version, run or decision.
 */
export async function publishKey(
  tx: Db,
  input: { shiftId: string; status: 'PROVISIONAL' | 'FINAL'; entries: AnswerKeyEntry[] },
  by: string,
): Promise<{ key: KeyRow; created: boolean; run?: { id: string; totalChunks: number }; decided: number }> {
  await lockPublication(tx, 'shared');
  await lockShift(tx, input.shiftId);
  const entries = canonicalEntries(input.entries);
  const latest = await latestKey(tx, input.shiftId);
  if (latest && latest.status === input.status && stableStringify(canonicalEntries(latest.entries)) === stableStringify(entries)) {
    return { key: latest, created: false, decided: 0 };
  }
  const version = (latest?.version ?? 0) + 1;
  const [key] = await tx
    .insert(answerKeys)
    .values({ id: `${input.shiftId}-v${version}`, shiftId: input.shiftId, version, status: input.status, entries, publishedBy: by, publishedAt: clock.nowIso() })
    .returning();
  const decided = input.status === 'FINAL' ? await decideObjections(tx, input.shiftId, key) : 0;
  const run = await createRun(tx, input.shiftId, key.id);
  return { key, created: true, run, decided };
}

/**
 * C13: an objection on q is upheld iff the final key's entry for q differs from the entry of the
 * provisional key it was filed against. Only PAID objections are decided, and each exactly once
 * (the status moves on), so a second FINAL publish or a redelivered payment decides nothing twice.
 */
export async function decideObjections(tx: Db, shiftId: string, finalKey: KeyRow): Promise<number> {
  const paid = await tx
    .select()
    .from(objections)
    .where(and(eq(objections.shiftId, shiftId), eq(objections.status, 'PAID')))
    .orderBy(objections.id)
    .for('update');
  if (paid.length === 0) return 0;
  const filedIds = [...new Set(paid.map((o) => o.keyVersionId))];
  const filedKeys = await tx.select().from(answerKeys).where(inArray(answerKeys.id, filedIds));
  const byQ = (entries: AnswerKeyEntry[]) => new Map(entries.map((e) => [e.q, e]));
  const filed = new Map(filedKeys.map((k) => [k.id, byQ(k.entries)]));
  const final = byQ(finalKey.entries);
  const decisions = paid.map((o) => ({
    objectionId: o.id,
    candidateId: o.candidateId,
    upheld: entryChanged(filed.get(o.keyVersionId)?.get(o.questionNo), final.get(o.questionNo)),
  }));
  const now = clock.nowIso();
  for (const upheld of [true, false]) {
    const ids = decisions.filter((d) => d.upheld === upheld).map((d) => d.objectionId);
    if (ids.length === 0) continue;
    await tx
      .update(objections)
      .set({ status: upheld ? 'UPHELD' : 'REJECTED', decidedAt: now, decidedKeyVersionId: finalKey.id })
      .where(and(inArray(objections.id, ids), eq(objections.status, 'PAID')));
  }
  for (let i = 0; i < decisions.length; i += DECISIONS_PER_EVENT) {
    const batch = decisions.slice(i, i + DECISIONS_PER_EVENT);
    // Each objection is decided once, so the batch's first objection makes a unique aggregate:
    // a consumer that ignores "older" aggregate versions can never drop a later batch.
    await appendEvent(tx, { type: 'ObjectionsDecided', aggregateId: `objection-decision:${batch[0].objectionId}`, payload: { decisions: batch } });
  }
  return decisions.length;
}

/** ObjectionFeePaid: AWAITING_PAYMENT → PAID; paid after the final key → decided at once. */
export async function markObjectionPaid(tx: Db, p: { objectionId: string; orderId: string }): Promise<'paid' | 'duplicate'> {
  const [found] = await tx.select({ shiftId: objections.shiftId }).from(objections).where(eq(objections.id, p.objectionId));
  // A fee for an objection we have not stored: fail so the queue retries with back-off.
  if (!found) throw new Error(`ObjectionFeePaid for unknown objection ${p.objectionId}`);
  await lockShift(tx, found.shiftId);
  const updated = await tx
    .update(objections)
    .set({ status: 'PAID', orderId: p.orderId, paidAt: clock.nowIso() })
    .where(and(eq(objections.id, p.objectionId), eq(objections.status, 'AWAITING_PAYMENT')))
    .returning();
  if (updated.length === 0) return 'duplicate';
  const key = await latestKey(tx, found.shiftId);
  if (key?.status === 'FINAL') await decideObjections(tx, found.shiftId, key);
  return 'paid';
}
