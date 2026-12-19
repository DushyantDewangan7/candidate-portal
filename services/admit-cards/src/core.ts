import { createHash } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { buckets, queues, reportingTimeFor } from '@ph/contracts';
import { appendEvent, clock, currentTraceId, env, faults, maskName, qrToken, queue, s3, type Db } from '@ph/platform';
import type { Queue } from 'bullmq';
import { candidates, cards, runs, tasks } from './schema';
import { renderCardPdf } from './pdf';

export type Candidate = typeof candidates.$inferSelect;
export type Card = typeof cards.$inferSelect;
export type RevokeReason = 'PHOTO_UPDATED' | 'CENTRE_CHANGED' | 'REISSUED';

export interface UrgentJob {
  candidateId: string;
  photoVersion: number;
  seatVersion: number;
  traceId: string;
}

/** Crash hooks for tests: lets a test stop a generation at the worst moment. */
export interface GenerateHooks {
  /** Runs after the PDF is in object storage and before the card row commits. */
  afterPdfPut?: (candidateId: string, pdfKey: string) => Promise<void> | void;
}

export type GenerateOutcome = 'ISSUED' | 'UNCHANGED' | 'NO_SEAT' | 'NOT_CONFIRMED' | 'UNKNOWN';

export const pdfKeyFor = (candidateId: string, version: number) => `${candidateId}/v${version}.pdf`;

/**
 * Card ids are derived from (candidate, version): a generation retried after a crash prints the
 * same QR into the same object key, so the overwrite is byte-for-byte the same card.
 */
export function cardIdFor(candidateId: string, version: number): string {
  const h = createHash('sha256').update(`admit-card:${candidateId}:v${version}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Version 2 (with reportingTime) unless this producer is pinned to v1, by env or at runtime by the
 * `admit-cards` fault switch `eventVersion` (scenario 17 runs old and new producers side by side).
 */
async function issuedEventVersion(): Promise<1 | 2> {
  const runtime = (await faults.get('admit-cards')).eventVersion;
  const v = runtime !== undefined ? String(runtime) : env('ADMIT_CARD_EVENT_VERSION', '2');
  return v === '1' ? 1 : 2;
}

/** Creates the projection row if this is the first event about the candidate, then locks it. */
export async function lockCandidate(tx: Db, candidateId: string): Promise<Candidate> {
  await tx.insert(candidates).values({ candidateId, updatedAt: clock.nowIso() }).onConflictDoNothing();
  const [row] = await tx.select().from(candidates).where(eq(candidates.candidateId, candidateId)).for('update');
  return row;
}

export async function currentIssued(tx: Db, candidateId: string): Promise<Card | undefined> {
  const [card] = await tx.select().from(cards).where(and(eq(cards.candidateId, candidateId), eq(cards.status, 'ISSUED')));
  return card;
}

/** Marks a card REVOKED and announces it, in the caller's transaction. */
export async function revokeCard(tx: Db, card: Card, reason: RevokeReason, causationId: string | null = null): Promise<void> {
  const updated = await tx
    .update(cards)
    .set({ status: 'REVOKED', revokedAt: clock.nowIso(), revokeReason: reason })
    .where(and(eq(cards.id, card.id), eq(cards.status, 'ISSUED')))
    .returning({ id: cards.id });
  if (!updated.length) return;
  await appendEvent(tx, {
    type: 'AdmitCardRevoked',
    aggregateId: `card:${card.id}`,
    aggregateVersion: 2,
    causationId,
    payload: { candidateId: card.candidateId, cardId: card.id, version: card.version, reason },
  });
}

/**
 * Adds a job unless a live one with the same id exists. BullMQ keeps completed jobs for a while
 * and would silently ignore a re-add with their id, so a completed one is removed first (its work
 * is evidently not finished, or nobody would be asking again). A failed job is a dead letter and
 * is left for ops.
 */
export async function ensureJob(q: Queue, name: string, jobId: string, data: object): Promise<'added' | 'live' | 'dead-letter'> {
  const existing = await q.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === 'failed') return 'dead-letter';
    if (state !== 'completed' && state !== 'unknown') return 'live';
    await existing.remove().catch(() => {});
  }
  await q.add(name, data, { jobId });
  return 'added';
}

export const urgentJobId = (candidateId: string, photoVersion: number, seatVersion: number) =>
  `urgent-${candidateId}-p${photoVersion}-s${seatVersion}`;

export async function enqueueUrgent(candidateId: string, photoVersion: number, seatVersion: number) {
  const data: UrgentJob = { candidateId, photoVersion, seatVersion, traceId: currentTraceId() };
  return ensureJob(queue(queues.admitCardUrgent), 'reissue', urgentJobId(candidateId, photoVersion, seatVersion), data);
}

/**
 * Photo or seat changed. If the candidate holds an ISSUED card it is now wrong: revoke it in this
 * transaction and ask the urgent queue for a new version of this one card. The job is added
 * before commit; if the commit then fails, the job finds the old card still current and does
 * nothing, and the redelivered event adds it again (ensureJob replaces the completed one).
 */
async function onCandidateChanged(tx: Db, c: Candidate, reason: RevokeReason, causationId: string): Promise<void> {
  const card = await currentIssued(tx, c.candidateId);
  if (card) {
    await revokeCard(tx, card, reason, causationId);
    await enqueueUrgent(c.candidateId, c.photoVersion, c.seatVersion);
    return;
  }
  // No card yet. Once cards have been released (any bulk run exists), a candidate seated later
  // (late confirmation, a seat event still in flight when the run took its snapshot) gets their
  // card through the urgent queue instead of falling through the gap until the next run.
  if (c.seatVersion > 0 && c.name) {
    const [released] = await tx.select({ id: runs.id }).from(runs).limit(1);
    if (released) await enqueueUrgent(c.candidateId, c.photoVersion, c.seatVersion);
  }
}

export async function applyConfirmed(tx: Db, p: { candidateId: string; name: string; photoKey: string; photoVersion: number }, occurredAt: string) {
  const c = await lockCandidate(tx, p.candidateId);
  const newerPhoto = p.photoVersion > c.photoVersion;
  await tx
    .update(candidates)
    .set({
      name: p.name,
      confirmedAt: c.confirmedAt ?? occurredAt,
      updatedAt: clock.nowIso(),
      ...(newerPhoto ? { photoKey: p.photoKey, photoVersion: p.photoVersion } : {}),
    })
    .where(eq(candidates.candidateId, p.candidateId));
}

export async function applyPhoto(tx: Db, p: { candidateId: string; photoKey: string; photoVersion: number }, eventId: string) {
  const c = await lockCandidate(tx, p.candidateId);
  if (p.photoVersion <= c.photoVersion) return 'stale' as const;
  const [next] = await tx
    .update(candidates)
    .set({ photoKey: p.photoKey, photoVersion: p.photoVersion, updatedAt: clock.nowIso() })
    .where(eq(candidates.candidateId, p.candidateId))
    .returning();
  await onCandidateChanged(tx, next, 'PHOTO_UPDATED', eventId);
  return 'applied' as const;
}

export interface SeatPayload {
  candidateId: string;
  centreId: string;
  centreName: string;
  district: string;
  shiftId: string;
  seatNo: number;
  room: string;
  groundFloor: boolean;
  scribe: boolean;
  assignmentVersion: number;
}

export async function applySeat(tx: Db, p: SeatPayload, eventId: string) {
  const c = await lockCandidate(tx, p.candidateId);
  // An older assignment arriving after a newer one (Review Focus 3) changes nothing.
  if (p.assignmentVersion <= c.seatVersion) return 'stale' as const;
  const [next] = await tx
    .update(candidates)
    .set({
      seatVersion: p.assignmentVersion,
      centreId: p.centreId,
      centreName: p.centreName,
      district: p.district,
      shiftId: p.shiftId,
      room: p.room,
      seatNo: p.seatNo,
      groundFloor: p.groundFloor,
      scribe: p.scribe,
      updatedAt: clock.nowIso(),
    })
    .where(eq(candidates.candidateId, p.candidateId))
    .returning();
  await onCandidateChanged(tx, next, 'CENTRE_CHANGED', eventId);
  return 'applied' as const;
}

/** Photos are immutable per key (a new photo gets a new key), so a small cache is safe. */
const photoCache = new Map<string, Buffer | null>();
async function loadPhoto(key: string): Promise<Buffer | null> {
  if (photoCache.has(key)) return photoCache.get(key)!;
  let bytes: Buffer | null;
  try {
    bytes = await s3.get(buckets.photos, key);
  } catch (err) {
    // A missing object prints the placeholder box; anything else (storage down) retries the job.
    if (await s3.exists(buckets.photos, key)) throw err;
    bytes = null;
  }
  if (photoCache.size > 500) photoCache.delete(photoCache.keys().next().value!);
  photoCache.set(key, bytes);
  return bytes;
}

/**
 * Brings one candidate's card up to date with their current photo and seat, in one transaction
 * that holds the projection row lock:
 * - the ISSUED card already matches → nothing printed (a redelivered job is a no-op);
 * - otherwise version = max + 1, the PDF goes to `<candidateId>/v<version>.pdf` (a retry after a
 *   crash computes the same version and overwrites the same key: no duplicate object or row),
 *   any older ISSUED card is revoked, and AdmitCardIssued is written to the outbox.
 * Either way, the candidate's pending bulk tasks are marked DONE in the same transaction.
 */
export async function generateCard(
  db: Db,
  candidateId: string,
  opts: { runId?: string; hooks?: GenerateHooks } = {},
): Promise<{ outcome: GenerateOutcome; card?: Card }> {
  return db.transaction(async (tx) => {
    const [c] = await tx.select().from(candidates).where(eq(candidates.candidateId, candidateId)).for('update');
    if (!c) return { outcome: 'UNKNOWN' as const };
    if (!c.name || !c.photoKey) return { outcome: 'NOT_CONFIRMED' as const };
    if (c.seatVersion === 0 || !c.centreId || !c.shiftId) return { outcome: 'NO_SEAT' as const };

    const all = await tx.select().from(cards).where(eq(cards.candidateId, candidateId)).orderBy(desc(cards.version));
    const current = all.find((k) => k.status === 'ISSUED');
    if (current && current.photoVersion === c.photoVersion && current.seatVersion === c.seatVersion) {
      await markTasksDone(tx, candidateId);
      return { outcome: 'UNCHANGED' as const, card: current };
    }

    const version = (all[0]?.version ?? 0) + 1;
    const cardId = cardIdFor(candidateId, version);
    const pdfKey = pdfKeyFor(candidateId, version);
    const issuedAt = clock.nowIso();
    const reportingTime = reportingTimeFor(c.shiftId);
    const pdf = await renderCardPdf({
      cardId, version, candidateId, name: c.name, centreId: c.centreId, centreName: c.centreName ?? c.centreId,
      district: c.district ?? '', shiftId: c.shiftId, room: c.room ?? '', seatNo: c.seatNo ?? 0,
      groundFloor: !!c.groundFloor, scribe: !!c.scribe, reportingTime, photo: await loadPhoto(c.photoKey),
      photoVersion: c.photoVersion, verifyUrl: `${env('WEB_URL', 'http://localhost:8080')}/verify/${qrToken(cardId)}`, issuedAt,
    });
    await s3.put(buckets.admitCards, pdfKey, pdf, 'application/pdf');
    await opts.hooks?.afterPdfPut?.(candidateId, pdfKey);

    // Revoke first: the partial unique index allows one ISSUED card per candidate at any moment.
    if (current) await revokeCard(tx, current, current.photoVersion !== c.photoVersion ? 'PHOTO_UPDATED' : current.seatVersion !== c.seatVersion ? 'CENTRE_CHANGED' : 'REISSUED');
    const [card] = await tx
      .insert(cards)
      .values({
        id: cardId, candidateId, version, status: 'ISSUED', pdfKey, photoVersion: c.photoVersion, seatVersion: c.seatVersion,
        centreId: c.centreId, centreName: c.centreName ?? c.centreId, district: c.district ?? '', shiftId: c.shiftId,
        room: c.room ?? '', seatNo: c.seatNo ?? 0, reportingTime, runId: opts.runId ?? null, issuedAt,
      })
      .returning();
    const payload = {
      candidateId, cardId, version, pdfKey, centreId: card.centreId, centreName: card.centreName, shiftId: card.shiftId,
      seatNo: card.seatNo, room: card.room, maskedName: maskName(c.name), issuedAt,
    };
    const eventVersion = await issuedEventVersion();
    await appendEvent(tx, {
      type: 'AdmitCardIssued',
      version: eventVersion,
      aggregateId: `card:${cardId}`,
      aggregateVersion: 1,
      payload: eventVersion === 2 ? { ...payload, reportingTime } : payload,
    });
    await markTasksDone(tx, candidateId);
    return { outcome: 'ISSUED' as const, card };
  });
}

/** Any pending bulk task of this candidate is satisfied by the card they now hold. */
async function markTasksDone(tx: Db, candidateId: string): Promise<void> {
  await tx
    .update(tasks)
    .set({ status: 'DONE', doneAt: clock.nowIso() })
    .where(and(eq(tasks.candidateId, candidateId), eq(tasks.status, 'PENDING')));
}

/** Urgent queue: one candidate whose card was revoked by a photo or seat change. */
export async function processUrgent(db: Db, job: Pick<UrgentJob, 'candidateId'>) {
  const r = await generateCard(db, job.candidateId);
  if (r.outcome !== 'ISSUED' && r.outcome !== 'UNCHANGED') throw new Error(`cannot reissue card for ${job.candidateId}: ${r.outcome}`);
  return { outcome: r.outcome, version: r.card?.version };
}

/** What a candidate (with URL) or staff (without) see about one candidate's card. */
export async function cardStatus(db: Db, candidateId: string, withUrl: boolean) {
  const [c] = await db.select().from(candidates).where(eq(candidates.candidateId, candidateId));
  const all = await db.select().from(cards).where(eq(cards.candidateId, candidateId)).orderBy(desc(cards.version));
  const history = all.map((k) => ({
    version: k.version, cardId: k.id, status: k.status, issuedAt: k.issuedAt, revokedAt: k.revokedAt, revokeReason: k.revokeReason,
  }));
  const current = all.find((k) => k.status === 'ISSUED');
  if (current) {
    return {
      candidateId,
      status: 'ISSUED' as const,
      version: current.version,
      cardId: current.id,
      issuedAt: current.issuedAt,
      centre: { centreId: current.centreId, centreName: current.centreName, district: current.district },
      shiftId: current.shiftId,
      room: current.room,
      seatNo: current.seatNo,
      reportingTime: current.reportingTime,
      // Only the current version is ever offered for download.
      ...(withUrl ? { downloadUrl: await s3.presignGet(buckets.admitCards, current.pdfKey) } : {}),
      history,
    };
  }
  const queued = await queuedPosition(db, candidateId);
  const latest = all[0];
  if (queued || (latest && c && c.seatVersion > 0)) {
    return {
      candidateId,
      status: 'QUEUED' as const,
      ...(queued ? { run: queued.run, position: queued.position } : {}),
      ...(latest ? { replacing: { version: latest.version, reason: latest.revokeReason } } : {}),
      history,
    };
  }
  return { candidateId, status: 'NOT_AVAILABLE' as const, reason: !c || c.seatVersion === 0 ? 'NO_SEAT' : 'NOT_GENERATED', history };
}

async function queuedPosition(db: Db, candidateId: string) {
  const res = await db.execute(sql`
    select t.run_id, t.chunk_no, r.total, r.done, r.status,
      (select count(*) from tasks o
        where o.run_id = t.run_id and o.status = 'PENDING' and (o.chunk_no, o.candidate_id) < (t.chunk_no, t.candidate_id)) as ahead
    from tasks t join runs r on r.id = t.run_id
    where t.candidate_id = ${candidateId} and t.status = 'PENDING' and r.status = 'RUNNING'
    order by r.created_at desc limit 1`);
  const row = (res as any).rows[0];
  if (!row) return null;
  return {
    run: { runId: row.run_id as string, total: Number(row.total), done: Number(row.done), status: row.status as string },
    position: Number(row.ahead) + 1,
  };
}
