import { performance } from 'node:perf_hooks';
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { shifts } from '@ph/contracts';
import { clock, getRedis, HttpError, type Db } from '@ph/platform';
import { cards, results, revisions, runs } from './schema';

/* ------------------------------------------------------------------------------------------
 * Which revision is visible (I6, Review Focus 4)
 *
 * The rule: the current revision is the highest revision_no with armed AND loaded AND
 * visible_from <= clock.now(). It is decided BEFORE any result row is read, and the time
 * comparison is made on every request against the clock, so a warm Redis cache (keyed by
 * revision number) can never show a revision before its minute.
 *
 * The armed+loaded list is cached in-process for at most 1 s so a burst of lookups costs one
 * small query per second, not one per request. The cache holds revision metadata, never the
 * time decision: moving the clock back takes effect on the very next request.
 * ------------------------------------------------------------------------------------------ */

export interface RevisionMeta {
  revisionNo: number;
  visibleFrom: string;
  visibleFromMs: number;
  reason: string;
  normalisationVersion: number;
  keyVersions: Record<string, number>;
  meritHash: string;
  count: number;
}

const META_TTL_MS = 1000;
let metaCache: { loadedAt: number; list: RevisionMeta[] } | undefined;

/** Forget the cached revision list (after a staging/disarm event, a rebuild, or between tests). */
export function invalidateRevisionCache(): void {
  metaCache = undefined;
}

/** Armed and fully loaded revisions, oldest first. Cache age uses the process's monotonic timer
 * (a cache lifetime, not domain time), so a frozen or moved test clock cannot keep it alive. */
async function armedRevisions(db: Db): Promise<RevisionMeta[]> {
  const age = metaCache ? performance.now() - metaCache.loadedAt : Infinity;
  if (metaCache && age >= 0 && age < META_TTL_MS) return metaCache.list;
  const rows = await db
    .select()
    .from(revisions)
    .where(and(eq(revisions.armed, true), eq(revisions.loaded, true), sql`${revisions.visibleFrom} is not null`))
    .orderBy(asc(revisions.revisionNo));
  const list = rows.map((r) => ({
    revisionNo: r.revisionNo,
    visibleFrom: new Date(r.visibleFrom!).toISOString(),
    visibleFromMs: new Date(r.visibleFrom!).getTime(),
    reason: r.reason ?? '',
    normalisationVersion: r.normalisationVersion ?? 0,
    keyVersions: r.keyVersions ?? {},
    meritHash: r.meritHash ?? '',
    count: r.count ?? 0,
  }));
  metaCache = { loadedAt: performance.now(), list };
  return list;
}

/** Every revision a reader may see right now, oldest first. The last one is current. */
export async function visibleRevisions(db: Db, now: Date = clock.now()): Promise<RevisionMeta[]> {
  const t = now.getTime();
  return (await armedRevisions(db)).filter((r) => r.visibleFromMs <= t);
}

/** The next armed revision still waiting for its minute, if any (it may be announced). */
async function nextScheduled(db: Db, now: Date): Promise<RevisionMeta | undefined> {
  const t = now.getTime();
  return (await armedRevisions(db)).find((r) => r.visibleFromMs > t);
}

export async function upcomingVisibleFrom(db: Db, now: Date = clock.now()): Promise<string | null> {
  return (await nextScheduled(db, now))?.visibleFrom ?? null;
}

/* ------------------------------------------------------------------------------------------
 * Result rows: Redis first (res:<revisionNo>:<candidateId>, 10 min), Postgres if Redis is
 * slow or down. Rows of a revision never change, so the cache needs no invalidation.
 * ------------------------------------------------------------------------------------------ */

type ResultRowDb = typeof results.$inferSelect;
const RESULT_TTL_SEC = 600;
const REDIS_TIMEOUT_MS = 250;
const cacheKey = (revisionNo: number, candidateId: string) => `res:${revisionNo}:${candidateId}`;

function withTimeout<T>(p: Promise<T>, ms = REDIS_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('redis timeout')), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** The candidate's row in each of the given revisions (null = no row in that revision). */
async function resultRows(db: Db, candidateId: string, revisionNos: number[]): Promise<Map<number, ResultRowDb | null>> {
  const out = new Map<number, ResultRowDb | null>();
  if (!revisionNos.length) return out;
  const keys = revisionNos.map((n) => cacheKey(n, candidateId));
  let cached: (string | null)[] = [];
  try {
    cached = await withTimeout(getRedis().mget(...keys));
  } catch {
    cached = []; // Redis unavailable: answer from Postgres
  }
  const missing: number[] = [];
  revisionNos.forEach((n, i) => {
    const hit = cached[i];
    if (hit === undefined || hit === null) missing.push(n);
    else out.set(n, JSON.parse(hit) as ResultRowDb | null);
  });
  if (missing.length) {
    const rows = await db
      .select()
      .from(results)
      .where(and(eq(results.candidateId, candidateId), inArray(results.revisionNo, missing)));
    const pipe = getRedis().pipeline();
    for (const n of missing) {
      const found = rows.find((r) => r.revisionNo === n) ?? null;
      out.set(n, found);
      // "null" is cached too, so repeated guesses at unknown roll numbers do not reach Postgres.
      pipe.set(cacheKey(n, candidateId), JSON.stringify(found), 'EX', RESULT_TTL_SEC);
    }
    await withTimeout(pipe.exec()).catch(() => {});
  }
  return out;
}

const raw = (rawQ: number) => Math.round(rawQ * 25) / 100; // quarter-marks → marks, 2 dp

export interface ResultView {
  candidateId: string;
  maskedName: string;
  revisionNo: number;
  reason: string;
  publishedAt: string;
  shiftId: string;
  raw: number;
  normalised: number;
  rank: number;
  selection: string | null;
  marks: { correct: number; wrong: number; blank: number; dropped: number };
  trace: { sheetId: string; imageSha256: string; keyVersion: number; normalisationVersion: number };
  history: { revisionNo: number; reason: string; publishedAt: string; raw: number; normalised: number; rank: number; selection: string | null }[];
}

const NOT_FOUND = () => new HttpError(404, 'not_found', 'No result matches that roll number and date of birth');

/**
 * The published result for one candidate. `dob`, when given (public lookup), must match;
 * a mismatch looks exactly like an unknown roll number.
 */
export async function lookupResult(db: Db, candidateId: string, dob?: string): Promise<ResultView> {
  const now = clock.now();
  // 1. Decide the revision first, from the clock.
  const visible = await visibleRevisions(db, now);
  if (!visible.length) {
    const next = await nextScheduled(db, now);
    throw next
      ? new HttpError(404, 'not_published', `Results will be published at ${next.visibleFrom}`, { visibleFrom: next.visibleFrom })
      : new HttpError(404, 'not_published', 'Results have not been published yet');
  }
  const current = visible[visible.length - 1];
  // 2. Only then read rows, for those revision numbers only.
  const rows = await resultRows(db, candidateId, visible.map((v) => v.revisionNo));
  const row = rows.get(current.revisionNo);
  if (!row || (dob !== undefined && row.dob !== dob)) throw NOT_FOUND();
  const history = visible.flatMap((v) => {
    const r = rows.get(v.revisionNo);
    return r ? [{ revisionNo: v.revisionNo, reason: v.reason, publishedAt: v.visibleFrom, raw: raw(r.rawQ), normalised: Number(r.normalised), rank: r.rank, selection: r.selection }] : [];
  });
  return {
    candidateId: row.candidateId,
    maskedName: row.maskedName,
    revisionNo: current.revisionNo,
    reason: current.reason,
    publishedAt: current.visibleFrom,
    shiftId: row.shiftId,
    raw: raw(row.rawQ),
    normalised: Number(row.normalised),
    rank: row.rank,
    selection: row.selection,
    marks: { correct: row.correct, wrong: row.wrong, blank: row.blank, dropped: row.dropped },
    trace: { sheetId: row.sheetId, imageSha256: row.imageSha256, keyVersion: row.keyVersion, normalisationVersion: row.normalisationVersion },
    history,
  };
}

/* ------------------------------------------------------------------------------------------
 * Admit cards
 * ------------------------------------------------------------------------------------------ */

type CardRow = typeof cards.$inferSelect;
const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);

function revokedField(c: CardRow): Record<string, string | null> {
  if (c.status === 'REPLACED') return { replacedAt: iso(c.revokedAt) };
  if (c.status === 'WITHDRAWN') return { withdrawnAt: iso(c.revokedAt) };
  return {};
}

async function latestVersionOf(db: Db, candidateId: string): Promise<number> {
  const [r] = await db.select({ v: sql<number>`max(${cards.version})` }).from(cards).where(eq(cards.candidateId, candidateId));
  return Number(r?.v ?? 0);
}

/** Public QR check: status and masked details only. Never photo, date of birth or phone (C2). */
export async function verifyCard(db: Db, cardId: string) {
  const [c] = await db.select().from(cards).where(eq(cards.cardId, cardId));
  if (!c) return null;
  const shift = shifts[c.shiftId];
  return {
    status: c.status,
    rollNo: c.candidateId,
    maskedName: c.maskedName,
    centreId: c.centreId,
    centreName: c.centreName,
    shiftId: c.shiftId,
    date: shift?.date ?? null,
    start: shift?.start ?? null,
    room: c.room,
    seatNo: c.seatNo,
    version: c.version,
    latestVersion: await latestVersionOf(db, c.candidateId),
    ...revokedField(c),
  };
}

/**
 * Where is my admit card? The newest card version, or, while a generation run is still going
 * and no card exists yet, how far the run has got (S6).
 */
export async function cardStatus(db: Db, candidateId: string) {
  const [c] = await db.select().from(cards).where(eq(cards.candidateId, candidateId)).orderBy(desc(cards.version)).limit(1);
  if (c) {
    const shift = shifts[c.shiftId];
    return {
      candidateId,
      status: c.status,
      cardId: c.cardId,
      version: c.version,
      maskedName: c.maskedName,
      centreId: c.centreId,
      centreName: c.centreName,
      shiftId: c.shiftId,
      date: shift?.date ?? null,
      start: shift?.start ?? null,
      room: c.room,
      seatNo: c.seatNo,
      issuedAt: iso(c.issuedAt),
      ...revokedField(c),
      ...(c.status === 'REPLACED' ? { message: 'A new version of this card is being generated' } : {}),
    };
  }
  const [run] = await db.select().from(runs).where(lt(runs.done, runs.total)).orderBy(desc(runs.startedAt)).limit(1);
  if (run) return { candidateId, status: 'QUEUED' as const, run: { runId: run.runId, done: run.done, total: run.total } };
  return { candidateId, status: 'NOT_ISSUED' as const };
}
