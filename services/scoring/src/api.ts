import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { and, asc, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { departmentIds, shifts } from '@ph/contracts';
import { clock, HttpError, requireAuth, type Db } from '@ph/platform';
import { answerKeys, helpdeskLookups, normalisations, objections, rescoringChunks, rescoringRuns, revisions, sheets, vacancies } from './schema';
import { latestKey, lockShift, publishKey, QUESTIONS } from './core';
import { enqueueChunks } from './saga';
import {
  candidateRevisions, checkPreconditions, createNormalisation, loadVacancies, raiseDisarmAlerts, rebuildMerit, recheckArmed, stageRevision,
} from './publication';
import { explainFor } from './explain';

export const OBJECTION_FEE_PAISE = 10_000;

const shiftIds = Object.keys(shifts) as [string, ...string[]];
const Entry = z.object({
  q: z.number().int().min(1).max(QUESTIONS),
  correct: z.array(z.enum(['A', 'B', 'C', 'D'])).max(4),
  dropped: z.boolean(),
});
const KeyBody = z
  .object({ shiftId: z.enum(shiftIds), status: z.enum(['PROVISIONAL', 'FINAL']), entries: z.array(Entry).length(QUESTIONS) })
  .superRefine((b, ctx) => {
    if (new Set(b.entries.map((e) => e.q)).size !== QUESTIONS) ctx.addIssue({ code: 'custom', message: `Every question 1..${QUESTIONS} must appear exactly once`, path: ['entries'] });
    b.entries.forEach((e, i) => {
      if (!e.dropped && e.correct.length === 0) ctx.addIssue({ code: 'custom', message: `Question ${e.q} needs a correct option or dropped: true`, path: ['entries', i] });
    });
  });
const ObjectionBody = z.object({ questionNo: z.number().int().min(1).max(QUESTIONS), claim: z.string().min(3).max(1000) });
const RevisionBody = z.object({ visibleFrom: z.string().min(10), reason: z.string().min(3).max(1000) });
const VacancyBody = z
  .record(z.string(), z.number().int().min(0).max(1_000_000))
  .refine((v) => Object.keys(v).every((k) => departmentIds.includes(k)), 'Unknown department id');
const RebuildBody = z.object({ revisionNo: z.number().int().min(1) });

const iso = (s: string | null | undefined) => (s ? new Date(s).toISOString() : null);

export function buildApi(db: Db): Router {
  const r = Router();

  /** Experts publish a key version (provisional for objections, then final). */
  r.post('/keys', requireAuth('expert'), async (req, res) => {
    const body = KeyBody.parse(req.body);
    const out = await db.transaction(async (tx) => {
      const published = await publishKey(tx, body, req.user!.sub);
      const disarmed = published.created ? await recheckArmed(tx, `key ${published.key.id} published`) : [];
      return { ...published, disarmed };
    });
    // After commit: the chunk rows are the truth; the sweeper re-adds jobs if this process dies here.
    if (out.run) await enqueueChunks(out.run.id, Array.from({ length: out.run.totalChunks }, (_, i) => i));
    await raiseDisarmAlerts(out.disarmed);
    const { entries: _e, ...key } = out.key;
    res.status(out.created ? 201 : 200).json({ key: { ...key, publishedAt: iso(key.publishedAt) }, created: out.created, run: out.run ?? null, objectionsDecided: out.decided });
  });

  r.get('/keys', requireAuth('expert', 'controller', 'ops', 'helpdesk'), async (_req, res) => {
    const rows = await db
      .select({ id: answerKeys.id, shiftId: answerKeys.shiftId, version: answerKeys.version, status: answerKeys.status, publishedAt: answerKeys.publishedAt })
      .from(answerKeys)
      .orderBy(asc(answerKeys.shiftId), asc(answerKeys.version));
    res.json({ keys: rows.map((k) => ({ ...k, publishedAt: iso(k.publishedAt) })) });
  });

  /** Public: the latest key of a shift (or ?version=n), so candidates can check and object. */
  r.get('/keys/:shiftId', async (req, res) => {
    const shiftId = String(req.params.shiftId);
    const version = req.query.version ? Number(req.query.version) : undefined;
    const key = version
      ? (await db.select().from(answerKeys).where(and(eq(answerKeys.shiftId, shiftId), eq(answerKeys.version, version))))[0]
      : await latestKey(db, shiftId);
    if (!key) throw new HttpError(404, 'not_found', `No answer key published for ${shiftId}`);
    res.json({ ...key, publishedAt: iso(key.publishedAt) });
  });

  /** A candidate objects to one question of their shift's provisional key, then pays ₹100 (purpose OBJECTION, ref = id). */
  r.post('/objections', requireAuth('candidate'), async (req, res) => {
    const body = ObjectionBody.parse(req.body);
    const candidateId = req.user!.candidateId!;
    const [sheet] = await db
      .select({ shiftId: sheets.shiftId })
      .from(sheets)
      .where(and(eq(sheets.candidateId, candidateId), isNotNull(sheets.shiftId)))
      .orderBy(sql`case when ${sheets.status} = 'ACTIVE' then 0 else 1 end`)
      .limit(1);
    if (!sheet?.shiftId) throw new HttpError(409, 'no_sheet', 'Your answer sheet has not been scanned yet, so objections cannot be filed');
    const shiftId = sheet.shiftId;
    const objection = await db.transaction(async (tx) => {
      await lockShift(tx, shiftId);
      const key = await latestKey(tx, shiftId);
      if (!key) throw new HttpError(409, 'no_key', 'No provisional key has been published yet');
      if (key.status !== 'PROVISIONAL') throw new HttpError(409, 'window_closed', 'The final key is out; objections are closed');
      const [existing] = await tx.select().from(objections).where(and(eq(objections.candidateId, candidateId), eq(objections.questionNo, body.questionNo)));
      if (existing) throw new HttpError(409, 'already_objected', `You have already objected to question ${body.questionNo}`, { objection: existing });
      const [row] = await tx
        .insert(objections)
        .values({ id: randomUUID(), candidateId, shiftId, questionNo: body.questionNo, claim: body.claim, keyVersionId: key.id, status: 'AWAITING_PAYMENT', createdAt: clock.nowIso() })
        .returning();
      return row;
    });
    res.status(201).json({ objection, payment: { purpose: 'OBJECTION', ref: objection.id, amountPaise: OBJECTION_FEE_PAISE } });
  });

  r.get('/objections/me', requireAuth('candidate'), async (req, res) => {
    const rows = await db.select().from(objections).where(eq(objections.candidateId, req.user!.candidateId!)).orderBy(asc(objections.questionNo));
    res.json({ objections: rows });
  });

  r.get('/objections', requireAuth('expert', 'controller', 'finance', 'ops'), async (req, res) => {
    const shiftId = typeof req.query.shiftId === 'string' ? req.query.shiftId : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const conds = [shiftId ? eq(objections.shiftId, shiftId) : undefined, status ? eq(objections.status, status as any) : undefined].filter(Boolean);
    const rows = await db.select().from(objections).where(conds.length ? and(...(conds as any)) : undefined).orderBy(asc(objections.questionNo), asc(objections.candidateId)).limit(5000);
    const byQuestion: Record<number, number> = {};
    for (const o of rows) byQuestion[o.questionNo] = (byQuestion[o.questionNo] ?? 0) + 1;
    res.json({ objections: rows, byQuestion });
  });

  r.get('/rescoring/runs', requireAuth('expert', 'controller', 'ops'), async (_req, res) => {
    const runs = await db.select().from(rescoringRuns).orderBy(desc(rescoringRuns.createdAt)).limit(100);
    res.json({ runs });
  });

  r.get('/rescoring/runs/:id', requireAuth('expert', 'controller', 'ops'), async (req, res) => {
    const [run] = await db.select().from(rescoringRuns).where(eq(rescoringRuns.id, String(req.params.id)));
    if (!run) throw new HttpError(404, 'not_found', 'No such run');
    const chunks = await db
      .select({ chunkNo: rescoringChunks.chunkNo, status: rescoringChunks.status, attempts: rescoringChunks.attempts, lastError: rescoringChunks.lastError })
      .from(rescoringChunks)
      .where(eq(rescoringChunks.runId, run.id))
      .orderBy(asc(rescoringChunks.chunkNo));
    res.json({ run, chunks });
  });

  r.post('/normalisations', requireAuth('controller'), async (req, res) => {
    const { normalisation, created } = await createNormalisation(db, req.user!.sub);
    res.status(created ? 201 : 200).json({ normalisation, created });
  });

  r.get('/normalisations', requireAuth('controller', 'ops', 'helpdesk'), async (_req, res) => {
    res.json({ normalisations: await db.select().from(normalisations).orderBy(desc(normalisations.version)) });
  });

  r.put('/vacancies', requireAuth('controller'), async (req, res) => {
    const body = VacancyBody.parse(req.body);
    const now = clock.nowIso();
    const rows = Object.entries(body).map(([departmentId, seats]) => ({ departmentId, seats, updatedAt: now }));
    if (rows.length) {
      await db.insert(vacancies).values(rows).onConflictDoUpdate({ target: vacancies.departmentId, set: { seats: sql`excluded.seats`, updatedAt: now } });
    }
    res.json({ vacancies: await loadVacancies(db) });
  });

  r.get('/vacancies', requireAuth('controller', 'ops', 'department', 'helpdesk'), async (_req, res) => {
    res.json({ vacancies: await loadVacancies(db) });
  });

  /** The checklist the controller sees before scheduling a publication. */
  r.get('/publication/preconditions', requireAuth('controller', 'ops'), async (_req, res) => {
    const pre = await checkPreconditions(db, { forRevision: true });
    res.json({ ok: pre.ok, checks: pre.checks, latestNormalisation: pre.latestNorm?.version ?? null });
  });

  r.post('/revisions', requireAuth('controller'), async (req, res) => {
    const body = RevisionBody.parse(req.body);
    const rev = await stageRevision(db, body, req.user!.sub);
    res.status(201).json({ revision: { ...rev, visibleFrom: iso(rev.visibleFrom) } });
  });

  r.get('/revisions', requireAuth('controller', 'ops', 'helpdesk'), async (_req, res) => {
    const rows = await db.select().from(revisions).orderBy(desc(revisions.revisionNo));
    res.json({ revisions: rows.map((x) => ({ ...x, visibleFrom: iso(x.visibleFrom) })), now: clock.nowIso() });
  });

  r.get('/results/me/revisions', requireAuth('candidate'), async (req, res) => {
    res.json({ revisions: await candidateRevisions(db, req.user!.candidateId!) });
  });

  r.get('/results/me/explain', requireAuth('candidate'), async (req, res) => {
    res.json(await explainFor(db, req.user!.candidateId!));
  });

  /** Helpdesk: the same explanation for a caller; every lookup is audited (C16). */
  r.get('/results/:candidateId/explain', requireAuth('helpdesk', 'ops'), async (req, res) => {
    const candidateId = String(req.params.candidateId);
    await db.insert(helpdeskLookups).values({ id: randomUUID(), staffSub: req.user!.sub, candidateId, at: clock.nowIso() });
    res.json(await explainFor(db, candidateId));
  });

  /** S18: delete a revision's merit rows and rebuild them from stored history; compare the hash. */
  r.post('/merit/rebuild', requireAuth('ops'), async (req, res) => {
    const { revisionNo } = RebuildBody.parse(req.body);
    res.json(await rebuildMerit(db, revisionNo));
  });

  return r;
}
