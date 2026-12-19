import { and, eq, lt, sql } from 'drizzle-orm';
import {
  buckets, ResultRowV1,
  type AdmitCardIssued, type AdmitCardRevoked, type AdmitCardRunProgress, type EventEnvelope, type ResultRevisionDisarmed,
  type ResultRevisionStaged, type ResultRow,
} from '@ph/contracts';
import { maskName, s3, type Db, type HandlerSpec } from '@ph/platform';
import { cards, results, revisions, runs, type CardStatus } from './schema';
import { invalidateRevisionCache } from './core';

const BATCH = 1000;

/** Card events of one candidate are applied one at a time (the consumer runs several in parallel). */
async function lockCandidate(tx: Db, candidateId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pq-card:${candidateId}`}))`);
}

/**
 * Admit card issued. Pinned to version 1 on purpose: this service is the "old consumer" of
 * scenario 17. When admit-cards emits v2 (with reportingTime), the platform reads it with the v1
 * schema and the extra field is dropped; nothing here changes.
 */
async function onCardIssued(e: EventEnvelope<AdmitCardIssued>, tx: Db) {
  const p = e.payload;
  await lockCandidate(tx, p.candidateId);
  const held = await tx.select().from(cards).where(eq(cards.candidateId, p.candidateId));
  if (held.some((c) => c.cardId === p.cardId || c.version === p.version)) return; // already applied
  const base = {
    cardId: p.cardId, candidateId: p.candidateId, version: p.version, maskedName: p.maskedName, centreId: p.centreId,
    centreName: p.centreName, shiftId: p.shiftId, room: p.room, seatNo: p.seatNo, issuedAt: p.issuedAt,
  };
  const newer = held.filter((c) => c.version > p.version).sort((a, b) => a.version - b.version);
  if (newer.length) {
    // Out of order: we already hold a newer version. The old card never becomes current; it is
    // kept only so its QR code answers REPLACED (replaced when the next version was issued).
    await tx.insert(cards).values({ ...base, status: 'REPLACED', revokedAt: newer[0].issuedAt, revokeReason: 'SUPERSEDED' }).onConflictDoNothing();
    return;
  }
  // A newer version supersedes whatever older card is still valid.
  await tx
    .update(cards)
    .set({ status: 'REPLACED', revokedAt: p.issuedAt, revokeReason: 'SUPERSEDED' })
    .where(and(eq(cards.candidateId, p.candidateId), eq(cards.status, 'VALID'), lt(cards.version, p.version)));
  await tx.insert(cards).values({ ...base, status: 'VALID' });
}

/** Card revoked: REPLACED, or WITHDRAWN when the reason says so. The time is the event's own. */
async function onCardRevoked(e: EventEnvelope<AdmitCardRevoked>, tx: Db) {
  const p = e.payload;
  await lockCandidate(tx, p.candidateId);
  const status: CardStatus = /withdraw/i.test(p.reason) ? 'WITHDRAWN' : 'REPLACED';
  const [card] = await tx.select().from(cards).where(eq(cards.cardId, p.cardId));
  if (!card) {
    const [m] = await tx.select({ v: sql<number | null>`max(${cards.version})` }).from(cards).where(eq(cards.candidateId, p.candidateId));
    // Older than the card we hold: nothing to do (if its issue event comes late, it is stored as REPLACED).
    if (m?.v !== null && m?.v !== undefined && Number(m.v) > p.version) return;
    // The issue event has not reached us yet: fail so the queue retries with back-off.
    throw new Error(`AdmitCardRevoked for card ${p.cardId} that has not been issued here yet`);
  }
  if (card.status === 'WITHDRAWN') return;
  if (card.status === 'REPLACED' && status === 'REPLACED') return;
  await tx
    .update(cards)
    .set({ status, revokedAt: card.revokedAt ?? e.occurredAt, revokeReason: p.reason })
    .where(eq(cards.cardId, p.cardId));
}

/** Progress of a bulk run; progress events can arrive out of order, so only ever move forward. */
async function onRunProgress(e: EventEnvelope<AdmitCardRunProgress>, tx: Db) {
  const p = e.payload;
  await tx
    .insert(runs)
    .values({ runId: p.runId, total: p.total, done: p.done, startedAt: e.occurredAt, updatedAt: e.occurredAt })
    .onConflictDoUpdate({
      target: runs.runId,
      set: {
        done: sql`greatest(${runs.done}, excluded.done)`,
        total: sql`greatest(${runs.total}, excluded.total)`,
        startedAt: sql`least(${runs.startedAt}, excluded.started_at)`,
        updatedAt: sql`greatest(${runs.updatedAt}, excluded.updated_at)`,
      },
    });
}

/** Scoring may name the object `rev-n.jsonl` or `results/rev-n.jsonl`; both live in the results bucket. */
async function downloadResults(key: string): Promise<Buffer> {
  try {
    return await s3.get(buckets.results, key);
  } catch (err) {
    const prefix = `${buckets.results}/`;
    if (key.startsWith(prefix)) return s3.get(buckets.results, key.slice(prefix.length));
    throw err;
  }
}

function parseResults(revisionNo: number, body: Buffer): ResultRow[] {
  const lines = body.toString('utf8').split('\n').filter((l) => l.trim() !== '');
  return lines.map((line, i) => {
    try {
      return ResultRowV1.parse(JSON.parse(line));
    } catch (err) {
      throw new Error(`Results file of revision ${revisionNo}, line ${i + 1}, is invalid: ${(err as Error).message.slice(0, 200)}`);
    }
  });
}

/**
 * Revision staged: load its results file (claim check) and arm it. The rows and `loaded = true`
 * commit in one transaction, so a revision is never visible half-loaded. A disarm that arrived
 * first is kept: `armed` is not overwritten.
 */
async function onRevisionStaged(e: EventEnvelope<ResultRevisionStaged>, tx: Db) {
  const p = e.payload;
  const [existing] = await tx.select().from(revisions).where(eq(revisions.revisionNo, p.revisionNo));
  if (existing?.loaded) return; // revisions are immutable: the first staging of a number wins
  const rows = parseResults(p.revisionNo, await downloadResults(p.resultsObjectKey));
  if (rows.length !== p.count) throw new Error(`Revision ${p.revisionNo}: file has ${rows.length} rows, event says ${p.count}`);
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH).map((r) => ({
      revisionNo: p.revisionNo, candidateId: r.candidateId, maskedName: maskName(r.name), dob: r.dob, shiftId: r.shiftId,
      sheetId: r.sheetId, imageKey: r.imageKey, imageSha256: r.imageSha256, keyVersion: r.keyVersion,
      normalisationVersion: r.normalisationVersion, rawQ: r.rawQ, correct: r.correct, wrong: r.wrong, blank: r.blank,
      dropped: r.dropped, normalised: r.normalised, rank: r.rank, selection: r.selection,
    }));
    await tx.insert(results).values(chunk).onConflictDoNothing();
  }
  const [{ n }] = await tx.select({ n: sql<number>`count(*)` }).from(results).where(eq(results.revisionNo, p.revisionNo));
  if (Number(n) !== p.count) throw new Error(`Revision ${p.revisionNo}: ${n} rows stored, expected ${p.count} (duplicate candidates in file?)`);
  const meta = {
    visibleFrom: p.visibleFrom, reason: p.reason, normalisationVersion: p.normalisationVersion, keyVersions: p.keyVersions,
    meritHash: p.meritHash, count: p.count, resultsObjectKey: p.resultsObjectKey, stagedAt: e.occurredAt, loaded: true,
  };
  await tx
    .insert(revisions)
    .values({ revisionNo: p.revisionNo, armed: true, ...meta })
    .onConflictDoUpdate({ target: revisions.revisionNo, set: meta });
  invalidateRevisionCache();
}

/** Revision disarmed (a precondition failed): hidden for good, even if this arrives after the minute. */
async function onRevisionDisarmed(e: EventEnvelope<ResultRevisionDisarmed>, tx: Db) {
  const p = e.payload;
  await tx
    .insert(revisions)
    .values({ revisionNo: p.revisionNo, armed: false, loaded: false, disarmedAt: e.occurredAt, disarmReason: p.reason })
    .onConflictDoUpdate({
      target: revisions.revisionNo,
      set: { armed: false, disarmedAt: sql`coalesce(${revisions.disarmedAt}, excluded.disarmed_at)`, disarmReason: sql`coalesce(${revisions.disarmReason}, excluded.disarm_reason)` },
    });
  invalidateRevisionCache();
}

export const handlers = {
  AdmitCardIssued: { version: 1, handle: onCardIssued },
  AdmitCardRevoked: onCardRevoked,
  AdmitCardRunProgress: onRunProgress,
  ResultRevisionStaged: onRevisionStaged,
  ResultRevisionDisarmed: onRevisionDisarmed,
} satisfies Record<string, HandlerSpec>;
