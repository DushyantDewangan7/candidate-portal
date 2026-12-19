import { and, desc, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import { buckets, ResultRowV1, type ResultRow } from '@ph/contracts';
import { computeNormalisation, normalise, rankMerit, selectCandidates, sha256Hex, stableStringify, type NormalisationParams } from '@ph/domain';
import { appendEvent, clock, faults, HttpError, raiseAlert, s3, type Db, type InvariantResult } from '@ph/platform';
import { lockPublication, rowsOf } from './core';
import { normalisationInputs, normalisations, results, revisions, vacancies } from './schema';

type NormRow = typeof normalisations.$inferSelect;
type RevisionRow = typeof revisions.$inferSelect;
export type ResultInsert = typeof results.$inferInsert;
export type Check = InvariantResult;

/** Fault switch component and key prefix (S14: produce a wrong normalisation on purpose). */
export const SCORING_FAULTS = 'scoring';
const SD_OVERRIDE = 'sdOverride_';

/** Latest key version per shift, as a SQL fragment (CTE `lk`). */
const LATEST_KEYS = sql`lk as (select distinct on (shift_id) id, shift_id, version, status from answer_keys order by shift_id, version desc)`;

/**
 * Hash of the exact scoring inputs a normalisation would use now: every ACTIVE sheet with its
 * candidate, shift, latest key version and raw score. A normalisation (and so a revision) is
 * current only while this hash still equals the one it was computed from.
 */
async function currentInputs(tx: Db): Promise<{ n: number; hash: string }> {
  const [r] = await rowsOf<{ n: number; hash: string }>(tx, sql`
    with ${LATEST_KEYS}
    select count(*)::int as n,
      encode(sha256(convert_to(coalesce(string_agg(
        s.sheet_id || ':' || s.candidate_id || ':' || s.shift_id || ':' || sc.key_version_id || ':' || sc.raw_q,
        ',' order by s.sheet_id collate "C"), ''), 'UTF8')), 'hex') as hash
    from sheets s
    join lk on lk.shift_id = s.shift_id
    join sheet_scores sc on sc.sheet_id = s.sheet_id and sc.key_version_id = lk.id
    where s.status = 'ACTIVE'`);
  return r;
}

export async function latestNormalisation(tx: Db): Promise<NormRow | undefined> {
  const [n] = await tx.select().from(normalisations).orderBy(desc(normalisations.version)).limit(1);
  return n;
}

/**
 * The publication gate (C8, C9, I6). Normalisation needs the scoring checks; staging and every
 * scheduler tick also need the latest normalisation to be computed from exactly today's inputs.
 */
export async function checkPreconditions(
  tx: Db,
  opts: { forRevision: boolean },
): Promise<{ ok: boolean; checks: Check[]; inputHash: string; latestNorm?: NormRow }> {
  const [c] = await rowsOf<Record<string, any>>(tx, sql`
    with ${LATEST_KEYS}
    select
      (select count(*)::int from sheets where status = 'ACTIVE') as active,
      (select count(*)::int from sheets where status = 'REVIEW') as review,
      (select string_agg(distinct s.shift_id, ',') from sheets s left join lk on lk.shift_id = s.shift_id
         where s.status = 'ACTIVE' and (lk.id is null or lk.status <> 'FINAL')) as not_final,
      (select count(*)::int from sheets s join lk on lk.shift_id = s.shift_id
         where s.status = 'ACTIVE' and not exists (select 1 from sheet_scores sc where sc.sheet_id = s.sheet_id and sc.key_version_id = lk.id)) as unscored,
      (select count(*)::int from sheets s where s.status = 'ACTIVE' and not exists (select 1 from candidates c where c.candidate_id = s.candidate_id)) as unknown_candidates,
      (select count(*)::int from (select candidate_id from sheets where status = 'ACTIVE' group by candidate_id having count(*) > 1) d) as duplicate_candidates,
      (select count(*)::int from rescoring_runs r join lk on lk.id = r.key_version_id where r.status = 'RUNNING') as running,
      (select count(*)::int from rescoring_runs r join lk on lk.id = r.key_version_id where r.status = 'STALLED') as stalled`);
  const checks: Check[] = [
    { id: 'sheets-present', name: 'There are scored sheets', ok: c.active > 0, detail: `${c.active} active sheets` },
    { id: 'no-review', name: 'No sheet is waiting for manual review', ok: c.review === 0, detail: `${c.review} in review` },
    { id: 'final-keys', name: 'Every shift has a FINAL key as its latest version', ok: !c.not_final, detail: c.not_final ? `not final: ${c.not_final}` : 'all final' },
    { id: 'all-scored', name: 'Every active sheet is scored on its shift’s final key', ok: c.unscored === 0, detail: `${c.unscored} unscored` },
    { id: 'no-running', name: 'No rescoring run in progress', ok: c.running === 0, detail: `${c.running} running` },
    { id: 'no-stalled', name: 'No rescoring run stalled', ok: c.stalled === 0, detail: `${c.stalled} stalled` },
    { id: 'candidates-known', name: 'Every sheet belongs to a confirmed candidate', ok: c.unknown_candidates === 0, detail: `${c.unknown_candidates} unknown` },
    { id: 'one-sheet-each', name: 'No candidate has two active sheets', ok: c.duplicate_candidates === 0, detail: `${c.duplicate_candidates} duplicated` },
  ];
  const inputs = await currentInputs(tx);
  const latestNorm = await latestNormalisation(tx);
  if (opts.forRevision) {
    const current = !!latestNorm && latestNorm.inputHash === inputs.hash;
    checks.push({
      id: 'normalisation-current',
      name: 'Latest normalisation was computed from the current final scores',
      ok: current,
      detail: !latestNorm ? 'no normalisation yet' : current ? `version ${latestNorm.version}` : `version ${latestNorm.version} is out of date (scores or keys changed)`,
    });
  }
  return { ok: checks.every((x) => x.ok), checks, inputHash: inputs.hash, latestNorm };
}

const failing = (checks: Check[]) => checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`).join('; ');

/**
 * POST /normalisations: a new version computed from every ACTIVE sheet's score on its final key.
 * A `scoring` fault `sdOverride_<shiftId>` replaces that shift's SD (S14's deliberate mistake);
 * the override is stored with the version. Re-running with nothing changed returns the latest.
 */
export async function createNormalisation(db: Db, by: string): Promise<{ normalisation: NormRow; created: boolean }> {
  return db.transaction(async (tx) => {
    await lockPublication(tx, 'exclusive');
    const pre = await checkPreconditions(tx, { forRevision: false });
    if (!pre.ok) throw new HttpError(409, 'preconditions_failed', `Normalisation is blocked: ${failing(pre.checks)}`, { checks: pre.checks });
    const rows = await rowsOf<{ sheet_id: string; candidate_id: string; shift_id: string; key_version_id: string; key_version: number; raw_q: number }>(tx, sql`
      with ${LATEST_KEYS}
      select s.sheet_id, s.candidate_id, s.shift_id, sc.key_version_id, lk.version as key_version, sc.raw_q
      from sheets s
      join lk on lk.shift_id = s.shift_id
      join sheet_scores sc on sc.sheet_id = s.sheet_id and sc.key_version_id = lk.id
      where s.status = 'ACTIVE'
      order by s.sheet_id collate "C"`);
    let params: NormalisationParams;
    try {
      params = computeNormalisation(rows.map((r) => ({ shiftId: r.shift_id, rawQ: r.raw_q })));
    } catch (err) {
      await raiseAlert('scoring.normalisation-blocked', (err as Error).message);
      throw new HttpError(409, 'normalisation_blocked', (err as Error).message);
    }
    const overrides: Record<string, number> = {};
    for (const [k, v] of Object.entries(await faults.get(SCORING_FAULTS))) {
      const shiftId = k.startsWith(SD_OVERRIDE) ? k.slice(SD_OVERRIDE.length) : '';
      const sd = Number(v);
      if (shiftId && Object.prototype.hasOwnProperty.call(params.perShift, shiftId) && sd > 0) {
        params.perShift[shiftId] = { ...params.perShift[shiftId], sd };
        overrides[shiftId] = sd;
      }
    }
    const keyVersionIds: Record<string, string> = {};
    const keyVersions: Record<string, number> = {};
    for (const r of rows) {
      keyVersionIds[r.shift_id] = r.key_version_id;
      keyVersions[r.shift_id] = r.key_version;
    }
    const latest = pre.latestNorm;
    if (latest && latest.inputHash === pre.inputHash && stableStringify(latest.params) === stableStringify(params)) {
      return { normalisation: latest, created: false };
    }
    const version = (latest?.version ?? 0) + 1;
    const [normalisation] = await tx
      .insert(normalisations)
      .values({ version, params, keyVersionIds, keyVersions, overrides, inputHash: pre.inputHash, sheetCount: rows.length, createdBy: by, createdAt: clock.nowIso() })
      .returning();
    for (let i = 0; i < rows.length; i += 5000) {
      await tx.insert(normalisationInputs).values(
        rows.slice(i, i + 5000).map((r) => ({ version, sheetId: r.sheet_id, candidateId: r.candidate_id, shiftId: r.shift_id, keyVersionId: r.key_version_id })),
      );
    }
    return { normalisation, created: true };
  });
}

/**
 * Results of one normalisation version, computed only from stored history: its recorded inputs,
 * their scores, the candidates, and a vacancies snapshot. Staging and the merit rebuild (S18) both
 * use this, so a rebuilt merit list is the same function of the same data.
 */
export async function computeResults(tx: Db, norm: NormRow, vac: Record<string, number>): Promise<ResultInsert[]> {
  const rows = await rowsOf<Record<string, any>>(tx, sql`
    select ni.sheet_id, ni.candidate_id, ni.shift_id, ni.key_version_id, k.version as key_version,
      sc.raw_q, sc.correct, sc.wrong, sc.blank, sc.dropped, s.image_key, s.sha256, c.name, c.dob, c.dept_prefs
    from normalisation_inputs ni
    join sheet_scores sc on sc.sheet_id = ni.sheet_id and sc.key_version_id = ni.key_version_id
    join answer_keys k on k.id = ni.key_version_id
    join sheets s on s.sheet_id = ni.sheet_id
    join candidates c on c.candidate_id = ni.candidate_id
    where ni.version = ${norm.version}`);
  if (rows.length !== norm.sheetCount) {
    throw new HttpError(409, 'history_incomplete', `Normalisation ${norm.version} recorded ${norm.sheetCount} inputs but ${rows.length} can be joined to scores and candidates`);
  }
  const normalised = new Map(rows.map((r) => [r.candidate_id as string, normalise(r.raw_q, r.shift_id, norm.params)]));
  const ranked = rankMerit(rows.map((r) => ({ candidateId: r.candidate_id, normalised: normalised.get(r.candidate_id)!, wrong: r.wrong, dob: r.dob })));
  const prefs = Object.fromEntries(rows.map((r) => [r.candidate_id as string, r.dept_prefs as string[]]));
  const selection = selectCandidates(ranked, prefs, vac);
  const byId = new Map(rows.map((r) => [r.candidate_id as string, r]));
  return ranked.map(({ candidateId, rank }) => {
    const r = byId.get(candidateId)!;
    return {
      revisionNo: 0, candidateId, name: r.name, dob: r.dob, shiftId: r.shift_id, sheetId: r.sheet_id,
      imageKey: r.image_key ?? '', imageSha256: r.sha256 ?? '', keyVersionId: r.key_version_id, keyVersion: r.key_version,
      normalisationVersion: norm.version, rawQ: r.raw_q, correct: r.correct, wrong: r.wrong, blank: r.blank, dropped: r.dropped,
      normalised: normalised.get(candidateId)!, rank, selection: selection[candidateId] ?? null,
    };
  });
}

/** sha256 of the ranked (candidateId, normalised, rank, selection) list. */
export function meritHashOf(rows: Pick<ResultInsert, 'candidateId' | 'normalised' | 'rank' | 'selection'>[]): string {
  const ordered = [...rows].sort((a, b) => a.rank - b.rank);
  return sha256Hex(stableStringify(ordered.map((r) => [r.candidateId, r.normalised, r.rank, r.selection ?? null])));
}

export function toResultRow(r: ResultInsert): ResultRow {
  return ResultRowV1.parse({
    candidateId: r.candidateId, name: r.name, dob: r.dob, shiftId: r.shiftId, sheetId: r.sheetId, imageKey: r.imageKey,
    imageSha256: r.imageSha256, keyVersion: r.keyVersion, normalisationVersion: r.normalisationVersion, rawQ: r.rawQ,
    correct: r.correct, wrong: r.wrong, blank: r.blank, dropped: r.dropped, normalised: r.normalised, rank: r.rank,
    selection: r.selection ?? null,
  });
}

async function insertResults(tx: Db, revisionNo: number, rows: ResultInsert[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 1000) {
    await tx.insert(results).values(rows.slice(i, i + 1000).map((r) => ({ ...r, revisionNo })));
  }
}

export async function loadVacancies(tx: Db): Promise<Record<string, number>> {
  const rows = await tx.select().from(vacancies).orderBy(vacancies.departmentId);
  return Object.fromEntries(rows.map((r) => [r.departmentId, r.seats]));
}

/**
 * Re-checks ARMED revisions: past their minute → PUBLISHED; before it, a failed precondition (or
 * a newer normalisation) → DISARMED with ResultRevisionDisarmed in this same transaction.
 * Returns alerts for the caller to raise. Called by the 1 s scheduler, by every handler that
 * changes sheets, by key publication and before staging.
 */
export async function recheckArmed(tx: Db, trigger: string): Promise<{ revisionNo: number; reason: string }[]> {
  const armed = await tx.select().from(revisions).where(eq(revisions.status, 'ARMED')).orderBy(revisions.revisionNo);
  if (armed.length === 0) return [];
  const now = clock.now();
  const disarmed: { revisionNo: number; reason: string }[] = [];
  let pre: Awaited<ReturnType<typeof checkPreconditions>> | undefined;
  for (const rev of armed) {
    if (new Date(rev.visibleFrom).getTime() <= now.getTime()) {
      await tx.update(revisions).set({ status: 'PUBLISHED', publishedAt: clock.nowIso() }).where(and(eq(revisions.revisionNo, rev.revisionNo), eq(revisions.status, 'ARMED')));
      continue;
    }
    pre ??= await checkPreconditions(tx, { forRevision: true });
    const sameNorm = pre.latestNorm?.version === rev.normalisationVersion;
    if (pre.ok && sameNorm) continue;
    const reason = !pre.ok
      ? `Precondition failed before the minute: ${failing(pre.checks)} [${trigger}]`
      : `Normalisation ${pre.latestNorm?.version} replaced ${rev.normalisationVersion} [${trigger}]`;
    const flipped = await tx
      .update(revisions)
      .set({ status: 'DISARMED', disarmedAt: clock.nowIso(), disarmReason: reason })
      .where(and(eq(revisions.revisionNo, rev.revisionNo), eq(revisions.status, 'ARMED')))
      .returning();
    if (flipped.length === 0) continue;
    await appendEvent(tx, { type: 'ResultRevisionDisarmed', aggregateId: `revision:${rev.revisionNo}`, aggregateVersion: 2, payload: { revisionNo: rev.revisionNo, reason } });
    disarmed.push({ revisionNo: rev.revisionNo, reason });
  }
  return disarmed;
}

export async function raiseDisarmAlerts(list: { revisionNo: number; reason: string }[]): Promise<void> {
  for (const d of list) await raiseAlert('scoring.revision-disarmed', `Result revision ${d.revisionNo} was disarmed: publication is blocked`, d);
}

/** The 1 s publication scheduler. */
export async function tickPublication(db: Db): Promise<void> {
  const [any] = await db.select({ n: revisions.revisionNo }).from(revisions).where(eq(revisions.status, 'ARMED')).limit(1);
  if (!any) return;
  const disarmed = await db.transaction(async (tx) => {
    await lockPublication(tx, 'exclusive');
    return recheckArmed(tx, 'scheduler');
  });
  await raiseDisarmAlerts(disarmed);
}

/**
 * POST /revisions (C8, I6, I7): checks the gate, computes every result from the latest
 * normalisation, writes `results/rev-<n>.jsonl`, stores the rows and announces the revision.
 * For n > 1, every department whose selections differ from the last revision departments were
 * told about gets one SelectionChanged.
 */
export async function stageRevision(db: Db, input: { visibleFrom: string; reason: string }, by: string): Promise<RevisionRow> {
  const visibleFrom = new Date(input.visibleFrom);
  if (Number.isNaN(visibleFrom.getTime())) throw new HttpError(400, 'bad_time', 'visibleFrom is not a time');
  if (visibleFrom.getTime() <= clock.now().getTime()) throw new HttpError(400, 'not_in_future', 'visibleFrom must be in the future');
  let disarmed: { revisionNo: number; reason: string }[] = [];
  try {
    return await db.transaction(async (tx) => {
      await lockPublication(tx, 'exclusive');
      disarmed = await recheckArmed(tx, 'checked before staging');
      const [armed] = await tx.select().from(revisions).where(eq(revisions.status, 'ARMED')).limit(1);
      if (armed) throw new HttpError(409, 'revision_armed', `Revision ${armed.revisionNo} is armed for ${new Date(armed.visibleFrom).toISOString()}; wait for it to go live`);
      const pre = await checkPreconditions(tx, { forRevision: true });
      if (!pre.ok) throw new HttpError(409, 'preconditions_failed', `Publication is blocked: ${failing(pre.checks)}`, { checks: pre.checks });
      const norm = pre.latestNorm!;
      const vac = await loadVacancies(tx);
      const rows = await computeResults(tx, norm, vac);
      const [last] = await tx.select({ n: revisions.revisionNo }).from(revisions).orderBy(desc(revisions.revisionNo)).limit(1);
      const revisionNo = (last?.n ?? 0) + 1;
      const resultsObjectKey = `rev-${revisionNo}.jsonl`;
      const meritHash = meritHashOf(rows);
      await insertResults(tx, revisionNo, rows);
      // Written before commit: if the transaction then fails, the next attempt reuses the number and overwrites it.
      await s3.put(buckets.results, resultsObjectKey, rows.map((r) => JSON.stringify(toResultRow(r))).join('\n') + '\n', 'application/x-ndjson');
      const [rev] = await tx
        .insert(revisions)
        .values({
          revisionNo, reason: input.reason, visibleFrom: visibleFrom.toISOString(), status: 'ARMED', normalisationVersion: norm.version,
          keyVersionIds: norm.keyVersionIds, keyVersions: norm.keyVersions, vacancies: vac, meritHash, resultsObjectKey,
          count: rows.length, createdBy: by, createdAt: clock.nowIso(),
        })
        .returning();
      await appendEvent(tx, {
        type: 'ResultRevisionStaged',
        aggregateId: `revision:${revisionNo}`,
        aggregateVersion: 1,
        payload: {
          revisionNo, visibleFrom: visibleFrom.toISOString(), reason: input.reason, normalisationVersion: norm.version,
          keyVersions: norm.keyVersions, meritHash, resultsObjectKey, count: rows.length,
        },
      });
      await announceSelectionChanges(tx, revisionNo, rows);
      return rev;
    });
  } finally {
    await raiseDisarmAlerts(disarmed);
  }
}

/** C18: per department, every candidate whose selection moved in or out of it since the last revision departments heard of. */
async function announceSelectionChanges(tx: Db, revisionNo: number, rows: ResultInsert[]): Promise<void> {
  const [prev] = await tx
    .select({ n: revisions.revisionNo })
    .from(revisions)
    .where(and(lt(revisions.revisionNo, revisionNo), ne(revisions.status, 'DISARMED')))
    .orderBy(desc(revisions.revisionNo))
    .limit(1);
  if (!prev) return;
  const before = new Map(
    (await tx.select({ id: results.candidateId, sel: results.selection }).from(results).where(eq(results.revisionNo, prev.n))).map((r) => [r.id, r.sel]),
  );
  const after = new Map(rows.map((r) => [r.candidateId, r.selection ?? null]));
  const byDept = new Map<string, { candidateId: string; from: string | null; to: string | null }[]>();
  for (const candidateId of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const from = before.get(candidateId) ?? null;
    const to = after.get(candidateId) ?? null;
    if (from === to) continue;
    for (const dept of new Set([from, to].filter((d): d is string => !!d))) {
      byDept.set(dept, [...(byDept.get(dept) ?? []), { candidateId, from, to }]);
    }
  }
  for (const departmentId of [...byDept.keys()].sort()) {
    await appendEvent(tx, {
      type: 'SelectionChanged',
      aggregateId: `department:${departmentId}`,
      aggregateVersion: revisionNo,
      payload: { revisionNo, departmentId, changes: byDept.get(departmentId)! },
    });
  }
}

/**
 * S18: deletes a revision's result rows and recomputes them from stored history. Kept only if the
 * recomputed merit hash equals the one announced; otherwise the transaction rolls back.
 */
export async function rebuildMerit(db: Db, revisionNo: number) {
  class Mismatch extends Error {
    constructor(public info: Record<string, unknown>) {
      super('merit hash mismatch');
    }
  }
  try {
    return await db.transaction(async (tx) => {
      await lockPublication(tx, 'exclusive');
      const [rev] = await tx.select().from(revisions).where(eq(revisions.revisionNo, revisionNo));
      if (!rev) throw new HttpError(404, 'not_found', `No revision ${revisionNo}`);
      const [norm] = await tx.select().from(normalisations).where(eq(normalisations.version, rev.normalisationVersion));
      const deleted = (await tx.delete(results).where(eq(results.revisionNo, revisionNo)).returning({ id: results.candidateId })).length;
      const rows = await computeResults(tx, norm, rev.vacancies);
      const recomputedHash = meritHashOf(rows);
      const info = { revisionNo, matches: recomputedHash === rev.meritHash && rows.length === rev.count, recomputedHash, publishedHash: rev.meritHash, deleted, count: rows.length };
      if (!info.matches) throw new Mismatch(info);
      await insertResults(tx, revisionNo, rows);
      return info;
    });
  } catch (err) {
    if (err instanceof Mismatch) {
      await raiseAlert('scoring.merit-rebuild-mismatch', `Rebuilt merit list for revision ${revisionNo} does not match the published hash`, err.info);
      return err.info;
    }
    throw err;
  }
}

/** Every revision visible to a candidate now (never a disarmed one), oldest first, with what changed. */
export async function candidateRevisions(db: Db, candidateId: string) {
  const rows = await db
    .select({ r: results, reason: revisions.reason, visibleFrom: revisions.visibleFrom, status: revisions.status })
    .from(results)
    .innerJoin(revisions, eq(revisions.revisionNo, results.revisionNo))
    .where(and(eq(results.candidateId, candidateId), inArray(revisions.status, ['ARMED', 'PUBLISHED']), sql`${revisions.visibleFrom} <= ${clock.nowIso()}::timestamptz`))
    .orderBy(results.revisionNo);
  const fields = ['rawQ', 'correct', 'wrong', 'blank', 'dropped', 'normalised', 'rank', 'selection', 'keyVersion', 'normalisationVersion'] as const;
  return rows.map((row, i) => {
    const prev = i > 0 ? rows[i - 1].r : undefined;
    return {
      revisionNo: row.r.revisionNo,
      reason: row.reason,
      visibleFrom: new Date(row.visibleFrom).toISOString(),
      result: { ...row.r, raw: row.r.rawQ / 4 },
      changes: prev ? fields.filter((f) => prev[f] !== row.r[f]).map((f) => ({ field: f, from: prev[f], to: row.r[f] })) : null,
    };
  });
}

/** For invariants: every revision's stored rows still hash to its announced meritHash. */
export async function storedMeritHash(tx: Db, revisionNo: number): Promise<{ hash: string; count: number }> {
  const rows = await tx.select({ candidateId: results.candidateId, normalised: results.normalised, rank: results.rank, selection: results.selection }).from(results).where(eq(results.revisionNo, revisionNo));
  return { hash: meritHashOf(rows), count: rows.length };
}
