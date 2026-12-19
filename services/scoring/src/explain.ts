import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { explainKeyChange, scoreSheet } from '@ph/domain';
import { clock, HttpError, type Db } from '@ph/platform';
import { answerKeys, normalisations, results, revisions, sheetScores, sheets } from './schema';

/**
 * "Why did my marks change?" (S10, I5): per-question differences between the provisional key and
 * the final key the published result used, raw marks before and after, the normalisation
 * parameters applied, and the trail back to the sheet image, key version and normalisation
 * version. Only for a revision whose minute has passed.
 */
export async function explainFor(db: Db, candidateId: string) {
  const [row] = await db
    .select({ r: results, reason: revisions.reason, visibleFrom: revisions.visibleFrom })
    .from(results)
    .innerJoin(revisions, eq(revisions.revisionNo, results.revisionNo))
    .where(and(eq(results.candidateId, candidateId), inArray(revisions.status, ['ARMED', 'PUBLISHED']), sql`${revisions.visibleFrom} <= ${clock.nowIso()}::timestamptz`))
    .orderBy(desc(results.revisionNo))
    .limit(1);
  if (!row) throw new HttpError(404, 'not_yet_published', 'No result has been published for this candidate yet');
  const r = row.r;
  const [finalKey] = await db.select().from(answerKeys).where(eq(answerKeys.id, r.keyVersionId));
  const [provisional] = await db
    .select()
    .from(answerKeys)
    .where(and(eq(answerKeys.shiftId, r.shiftId), eq(answerKeys.status, 'PROVISIONAL'), lt(answerKeys.version, finalKey.version)))
    .orderBy(desc(answerKeys.version))
    .limit(1);
  const [sheet] = await db.select().from(sheets).where(eq(sheets.sheetId, r.sheetId));
  const [norm] = await db.select().from(normalisations).where(eq(normalisations.version, r.normalisationVersion));
  const after = { rawQ: r.rawQ, marks: r.rawQ / 4, correct: r.correct, wrong: r.wrong, blank: r.blank, dropped: r.dropped };
  let before: typeof after | null = null;
  let changes: { q: number; change: string; marked: string; beforeQ: number; afterQ: number; deltaQ: number }[] = [];
  if (provisional && sheet?.responses) {
    const [stored] = await db
      .select()
      .from(sheetScores)
      .where(and(eq(sheetScores.sheetId, r.sheetId), eq(sheetScores.keyVersionId, provisional.id)));
    const b = stored ?? scoreSheet(sheet.responses, provisional.entries);
    before = { rawQ: b.rawQ, marks: b.rawQ / 4, correct: b.correct, wrong: b.wrong, blank: b.blank, dropped: b.dropped };
    changes = explainKeyChange(sheet.responses, provisional.entries, finalKey.entries).map((c) => ({ ...c, deltaQ: c.afterQ - c.beforeQ }));
  }
  return {
    candidateId,
    revisionNo: r.revisionNo,
    revisionReason: row.reason,
    visibleFrom: new Date(row.visibleFrom).toISOString(),
    raw: { before, after, deltaQ: before ? after.rawQ - before.rawQ : null },
    changes,
    normalisation: {
      version: norm.version,
      shiftId: r.shiftId,
      shift: norm.params.perShift[r.shiftId],
      overall: norm.params.overall,
      sdOverride: norm.overrides[r.shiftId] ?? null,
      formula: 'normalised = (raw - shiftMean) / shiftSD * overallSD + overallMean, rounded half away from zero to 2 dp',
      normalised: r.normalised,
    },
    rank: r.rank,
    selection: r.selection,
    trace: {
      sheetId: r.sheetId,
      imageKey: r.imageKey,
      imageSha256: r.imageSha256,
      provisionalKey: provisional ? { id: provisional.id, version: provisional.version } : null,
      finalKey: { id: finalKey.id, version: finalKey.version },
      normalisationVersion: norm.version,
    },
  };
}
