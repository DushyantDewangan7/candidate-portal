import express, { Router, type Request, type RequestHandler } from 'express';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { buckets } from '@ph/contracts';
import { assertSelfOr, clock, HttpError, requireAuth, s3, sha256, stableStringify, type Db } from '@ph/platform';
import { RESPONSES_RE, SERIAL_RE } from '../../../simulators/hub/src/sheet';
import { batches, manifestEntries, reviewTasks, sheetConflicts, sheets, type SheetStatus } from './schema';
import { resolveReview, storeSheet, type Sheet } from './core';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const Manifest = z.object({
  batchId: z.string().regex(ID_RE),
  hubId: z.string().optional(),
  sheets: z
    .array(z.object({ serial: z.string().regex(SERIAL_RE), sha256: z.string().regex(/^[0-9a-f]{64}$/) }))
    .min(1)
    .max(20_000)
    .refine((a) => new Set(a.map((s) => s.serial)).size === a.length, 'Serials must be unique within a batch'),
});
const ReviewBody = z.object({
  responses: z.string().regex(RESPONSES_RE, '150 characters, each A–D, - (blank) or * (several marked)'),
  candidateId: z.string().min(1).optional(),
  shiftId: z.string().min(1).optional(),
});

const STATUSES: SheetStatus[] = ['UPLOADED', 'CAPTURED', 'REVIEW', 'FLAGGED', 'QUARANTINED'];
const staff = requireAuth('controller', 'ops');

/** Sheet images arrive as the raw request body (2 MB cap per sheet). */
const rawImage = express.raw({ type: () => true, limit: '2mb' });
const readImage: RequestHandler = (req, res, next) =>
  rawImage(req, res, (err?: any) =>
    next(err ? new HttpError(err.status ?? 400, err.type === 'entity.too.large' ? 'image_too_large' : 'bad_body', err.message) : undefined),
  );

function hubOf(req: Request): string {
  const hubId = req.user?.hubId;
  if (!hubId) throw new HttpError(403, 'no_hub', 'This login is not attached to a scanning hub');
  return hubId;
}

const chunks = <T>(a: T[], n = 1000): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const rowsOf = (r: unknown) => (r as { rows: any[] }).rows;

export function buildApi(db: Db): Router {
  const r = Router();

  /** A hub sees its own batches; controller and ops see all. */
  async function loadBatch(req: Request, batchId: string) {
    const [batch] = await db.select().from(batches).where(eq(batches.batchId, batchId));
    if (!batch) throw new HttpError(404, 'no_batch', 'No such batch; register its manifest first');
    if (req.user!.role === 'hub' && batch.hubId !== hubOf(req)) throw new HttpError(403, 'forbidden', 'This batch belongs to another hub');
    return batch;
  }

  /**
   * Manifest first (S7): the hub declares every serial and image hash before sending images.
   * Re-registering the same manifest is a no-op (200); a different one under the same id is 409.
   */
  r.post('/batches', requireAuth('hub'), async (req, res) => {
    const body = Manifest.parse(req.body);
    const hubId = hubOf(req);
    if (body.hubId && body.hubId !== hubId) throw new HttpError(403, 'forbidden', 'hubId does not match your login');
    const sorted = [...body.sheets].sort((a, b) => (a.serial < b.serial ? -1 : a.serial > b.serial ? 1 : 0));
    const manifestHash = sha256(stableStringify(sorted.map((s) => [s.serial, s.sha256])));
    const created = await db.transaction(async (tx) => {
      const [b] = await tx
        .insert(batches)
        .values({ batchId: body.batchId, hubId, manifestHash, expected: sorted.length, createdAt: clock.nowIso() })
        .onConflictDoNothing()
        .returning();
      if (!b) return false;
      for (const part of chunks(sorted)) await tx.insert(manifestEntries).values(part.map((s) => ({ batchId: body.batchId, serial: s.serial, sha256: s.sha256 })));
      return true;
    });
    if (!created) {
      const [existing] = await db.select().from(batches).where(eq(batches.batchId, body.batchId));
      if (existing.hubId !== hubId || existing.manifestHash !== manifestHash) {
        throw new HttpError(409, 'manifest_mismatch', 'A different manifest is already registered under this batch id');
      }
    }
    res.status(created ? 201 : 200).json({ batchId: body.batchId, hubId, expected: sorted.length, created });
  });

  /**
   * One sheet image. Same serial + same hash already stored → 200 no-op. Same serial with a
   * different image (any batch) → 409, recorded as a conflict for review, never overwritten.
   */
  r.put('/batches/:batchId/sheets/:serial', requireAuth('hub'), readImage, async (req, res) => {
    const batchId = String(req.params.batchId);
    const serial = String(req.params.serial);
    const batch = await loadBatch(req, batchId);
    const [entry] = await db.select().from(manifestEntries).where(and(eq(manifestEntries.batchId, batchId), eq(manifestEntries.serial, serial)));
    if (!entry) throw new HttpError(404, 'not_in_manifest', `Serial ${serial} is not in batch ${batchId}'s manifest`);
    const body = req.body as unknown;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new HttpError(400, 'empty_body', 'Send the sheet image as the request body');
    const sha = sha256(body);
    if (sha !== entry.sha256) throw new HttpError(422, 'sha_mismatch', 'Image does not match the manifest hash (damaged in transit?); send it again');
    const result = await storeSheet(db, { batchId, hubId: batch.hubId, serial, sha256: sha, body });
    if (result.kind === 'conflict') {
      throw new HttpError(409, 'sheet_conflict', `Serial ${serial} is already stored with a different image; flagged for review, not replaced`, {
        sheetId: result.sheet.sheetId, storedSha256: result.sheet.sha256, alreadyRecorded: result.repeated,
      });
    }
    res.status(result.kind === 'stored' ? 201 : 200).json({ sheetId: result.sheet.sheetId, serial, result: result.kind, status: result.sheet.status });
  });

  /** Serials in the manifest whose image has not arrived (a recorded conflict counts as arrived). */
  async function missingSerials(batchId: string): Promise<string[]> {
    const rows = rowsOf(
      await db.execute(sql`
        select e.serial from manifest_entries e
        where e.batch_id = ${batchId}
          and not exists (select 1 from sheets s where s.serial = e.serial and s.sha256 = e.sha256)
          and not exists (select 1 from sheet_conflicts c where c.serial = e.serial and c.new_sha = e.sha256)
        order by e.serial`),
    );
    return rows.map((x) => x.serial as string);
  }

  r.get('/batches/:batchId/missing', requireAuth('hub', 'controller', 'ops'), async (req, res) => {
    const batch = await loadBatch(req, String(req.params.batchId));
    const missing = await missingSerials(batch.batchId);
    res.json({ batchId: batch.batchId, expected: batch.expected, count: missing.length, missing });
  });

  r.get('/batches/:batchId', requireAuth('hub', 'controller', 'ops'), async (req, res) => {
    const batch = await loadBatch(req, String(req.params.batchId));
    const [counts] = rowsOf(
      await db.execute(sql`
        select
          count(s.serial)::int as stored,
          count(*) filter (where s.serial is null and exists (
            select 1 from sheet_conflicts c where c.serial = e.serial and c.new_sha = e.sha256))::int as conflicts
        from manifest_entries e
        left join sheets s on s.serial = e.serial and s.sha256 = e.sha256
        where e.batch_id = ${batch.batchId}`),
    );
    const byStatusRows = rowsOf(
      await db.execute(sql`
        select s.status, count(*)::int as n from manifest_entries e
        join sheets s on s.serial = e.serial and s.sha256 = e.sha256
        where e.batch_id = ${batch.batchId} group by s.status`),
    );
    const byStatus = Object.fromEntries(STATUSES.map((st) => [st, 0])) as Record<SheetStatus, number>;
    for (const row of byStatusRows) byStatus[row.status as SheetStatus] = row.n;
    res.json({
      batchId: batch.batchId, hubId: batch.hubId, createdAt: batch.createdAt, expected: batch.expected,
      stored: counts.stored, conflicts: counts.conflicts, missing: batch.expected - counts.stored - counts.conflicts, byStatus,
    });
  });

  // ─── Review (S8, C17) ────────────────────────────────────────────────────

  r.get('/review', staff, async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 100);
    const rows = await db
      .select({ task: reviewTasks, sheet: sheets })
      .from(reviewTasks)
      .innerJoin(sheets, eq(sheets.sheetId, reviewTasks.sheetId))
      .where(eq(reviewTasks.status, 'OPEN'))
      .orderBy(asc(reviewTasks.createdAt))
      .limit(limit);
    const serials = rows.map((x) => x.sheet.serial);
    const conflicts = serials.length ? await db.select().from(sheetConflicts).where(inArray(sheetConflicts.serial, serials)) : [];
    const tasks = await Promise.all(
      rows.map(async ({ task, sheet }) => ({
        taskId: task.taskId, kind: task.kind, createdAt: task.createdAt,
        sheetId: sheet.sheetId, serial: sheet.serial, status: sheet.status, flagReason: sheet.flagReason,
        candidateId: sheet.candidateId, shiftId: sheet.shiftId, batchId: sheet.batchId, sha256: sheet.sha256,
        imageUrl: await s3.presignGet(buckets.sheets, sheet.imageKey),
        conflictingImages: await Promise.all(
          conflicts
            .filter((c) => c.serial === sheet.serial)
            .map(async (c) => ({ sha256: c.newSha, batchId: c.batchId, at: c.createdAt, url: await s3.presignGet(buckets.sheets, c.imageKey) })),
        ),
      })),
    );
    const [{ n }] = rowsOf(await db.execute(sql`select count(*)::int as n from review_tasks where status = 'OPEN'`));
    res.json({ open: n, tasks });
  });

  r.get('/review/stats', staff, async (_req, res) => {
    const rows = rowsOf(await db.execute(sql`select kind, status, count(*)::int as n from review_tasks group by kind, status`));
    const byKind: Record<string, { open: number; done: number }> = { UNREADABLE: { open: 0, done: 0 }, CONFLICT: { open: 0, done: 0 } };
    for (const row of rows) byKind[row.kind][row.status === 'OPEN' ? 'open' : 'done'] = row.n;
    const open = Object.values(byKind).reduce((a, k) => a + k.open, 0);
    const done = Object.values(byKind).reduce((a, k) => a + k.done, 0);
    res.json({ open, done, byKind });
  });

  /** A person's reading of a sheet in review → CAPTURED (MANUAL) and SheetCaptured. */
  r.post('/review/:sheetId', staff, async (req, res) => {
    const body = ReviewBody.parse(req.body);
    const s = await resolveReview(db, String(req.params.sheetId), body, req.user!.sub);
    res.json({ sheetId: s.sheetId, serial: s.serial, status: s.status, source: s.source, candidateId: s.candidateId, shiftId: s.shiftId });
  });

  // ─── Sheets ──────────────────────────────────────────────────────────────

  /** A candidate's own sheet image: short-lived presigned URL, issued only after the ownership check. */
  const candidateView = async (s: Sheet) => ({
    sheetId: s.sheetId, serial: s.serial, shiftId: s.shiftId, status: s.status, imageUrl: await s3.presignGet(buckets.sheets, s.imageKey),
  });
  async function sheetsOf(candidateId: string) {
    const rows = await db.select().from(sheets).where(eq(sheets.candidateId, candidateId)).orderBy(asc(sheets.uploadedAt));
    if (!rows.length) throw new HttpError(404, 'no_sheet', 'No answer sheet has been scanned for you yet');
    return { candidateId, sheets: await Promise.all(rows.map(candidateView)) };
  }

  r.get('/sheets/me', requireAuth('candidate'), async (req, res) => {
    res.json(await sheetsOf(req.user!.candidateId!));
  });

  r.get('/sheets/stats', staff, async (_req, res) => {
    const rows = rowsOf(await db.execute(sql`select status, coalesce(shift_id, 'UNKNOWN') as shift_id, count(*)::int as n from sheets group by 1, 2`));
    const empty = () => Object.fromEntries(STATUSES.map((st) => [st, 0])) as Record<SheetStatus, number>;
    const byStatus = empty();
    const byShift: Record<string, Record<SheetStatus, number>> = {};
    for (const row of rows) {
      byStatus[row.status as SheetStatus] += row.n;
      (byShift[row.shift_id] ??= empty())[row.status as SheetStatus] += row.n;
    }
    const [extra] = rowsOf(
      await db.execute(sql`select (select count(*)::int from sheet_conflicts) as conflicts, (select count(*)::int from quarantine) as quarantined, (select count(*)::int from review_tasks where status = 'OPEN') as open_reviews`),
    );
    res.json({ total: Object.values(byStatus).reduce((a, b) => a + b, 0), byStatus, byShift, conflicts: extra.conflicts, quarantined: extra.quarantined, openReviews: extra.open_reviews });
  });

  /** Staff (and the candidate themself) by candidate id; any other candidate gets 403. */
  r.get('/candidates/:candidateId/sheet', requireAuth('candidate', 'controller', 'ops', 'helpdesk'), async (req, res) => {
    const candidateId = String(req.params.candidateId);
    assertSelfOr(req.user, candidateId, ['controller', 'ops', 'helpdesk']);
    res.json(await sheetsOf(candidateId));
  });

  return r;
}
