import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { buckets, type AttendanceRecorded } from '@ph/contracts';
import { appendEvent, clock, createLogger, HttpError, raiseAlert, s3, type Db } from '@ph/platform';
// The simulated sheet format has one definition, shared with the hub simulator (see sheet.ts).
import { parseSheetSvg } from '../../../simulators/hub/src/sheet';
import { attendance, attendanceBatches, quarantine, reviewTasks, sheetConflicts, sheets, type FlagReason, type SheetStatus } from './schema';
import { enqueueScan, type ScanJobData } from './queue';

const log = createLogger('scanning');

export type Sheet = typeof sheets.$inferSelect;
type SheetPatch = Partial<Omit<typeof sheets.$inferInsert, 'version' | 'updatedAt'>>;

/** Corrupt and conflict sheets may have no readable roll number; the flag still has to go out. */
export const UNKNOWN_CANDIDATE = 'UNKNOWN';

export const imageKeyFor = (serial: string, sha: string) => `${serial}/${sha}.svg`;

/**
 * Moves a sheet only if it is still in one of `from`: the guard that makes duplicate jobs,
 * redelivered events and racing reviewers produce one transition (and one event).
 */
async function transition(tx: Db, serial: string, from: SheetStatus[], patch: SheetPatch): Promise<Sheet | undefined> {
  const rows: Sheet[] = await tx
    .update(sheets)
    .set({ ...patch, version: sql`${sheets.version} + 1`, updatedAt: clock.nowIso() })
    .where(and(eq(sheets.serial, serial), inArray(sheets.status, from)))
    .returning();
  return rows[0];
}

async function emitCaptured(tx: Db, s: Sheet): Promise<void> {
  await appendEvent(tx, {
    type: 'SheetCaptured',
    aggregateId: `sheet:${s.serial}`,
    aggregateVersion: s.version,
    payload: {
      sheetId: s.sheetId, serial: s.serial, candidateId: s.candidateId!, shiftId: s.shiftId!, responses: s.responses!,
      imageKey: s.imageKey, sha256: s.sha256, source: s.source ?? 'MACHINE',
    },
  });
}

async function emitFlagged(tx: Db, s: Sheet, reason: FlagReason): Promise<void> {
  await appendEvent(tx, {
    type: 'SheetFlagged',
    aggregateId: `sheet:${s.serial}`,
    aggregateVersion: s.version,
    payload: { sheetId: s.sheetId, candidateId: s.candidateId ?? UNKNOWN_CANDIDATE, reason },
  });
}

async function openReviewTask(tx: Db, sheetId: string, kind: 'UNREADABLE' | 'CONFLICT'): Promise<void> {
  if (kind === 'CONFLICT') {
    // A conflict outranks an open "unreadable" task: the reviewer must look at both images.
    const updated = await tx.update(reviewTasks).set({ kind }).where(and(eq(reviewTasks.sheetId, sheetId), eq(reviewTasks.status, 'OPEN'))).returning();
    if (updated.length) return;
  }
  await tx.insert(reviewTasks).values({ taskId: randomUUID(), sheetId, kind, status: 'OPEN', createdAt: clock.nowIso() }).onConflictDoNothing();
}

/**
 * Attendance and captures of one shift are serialised against each other: captures take a
 * shared lock, an attendance update an exclusive one. Without it, a capture that read "not
 * absent" could commit just after attendance looked for captured sheets, and an absent
 * candidate's sheet would be scored.
 */
async function lockShift(tx: Db, shiftId: string, mode: 'shared' | 'exclusive'): Promise<void> {
  const key = `scan-attendance:${shiftId}`;
  await tx.execute(mode === 'shared' ? sql`select pg_advisory_xact_lock_shared(hashtext(${key}))` : sql`select pg_advisory_xact_lock(hashtext(${key}))`);
}

async function isAbsent(tx: Db, candidateId: string, shiftId: string): Promise<boolean> {
  const [a] = await tx.select({ present: attendance.present }).from(attendance).where(and(eq(attendance.candidateId, candidateId), eq(attendance.shiftId, shiftId)));
  return a ? !a.present : false; // no attendance yet: treated as present until a record says otherwise
}

/**
 * Readable answers (machine or person): CAPTURED + SheetCaptured, unless attendance marks the
 * candidate absent, in which case FLAGGED + SheetFlagged(ABSENT_WITH_SHEET) and it is not scored.
 */
export async function captureOrFlagAbsent(
  tx: Db,
  serial: string,
  from: SheetStatus[],
  d: { candidateId: string; shiftId: string; responses: string; source: 'MACHINE' | 'MANUAL' },
): Promise<Sheet | undefined> {
  await lockShift(tx, d.shiftId, 'shared');
  const absent = await isAbsent(tx, d.candidateId, d.shiftId);
  const s = await transition(tx, serial, from, {
    status: absent ? 'FLAGGED' : 'CAPTURED',
    flagReason: absent ? 'ABSENT_WITH_SHEET' : null,
    candidateId: d.candidateId,
    shiftId: d.shiftId,
    responses: d.responses,
    source: d.source,
  });
  if (!s) return undefined;
  if (absent) await emitFlagged(tx, s, 'ABSENT_WITH_SHEET');
  else await emitCaptured(tx, s);
  return s;
}

// ─── Upload ────────────────────────────────────────────────────────────────

export type StoreResult = { kind: 'stored' | 'duplicate'; sheet: Sheet } | { kind: 'conflict'; sheet: Sheet; repeated: boolean };

/**
 * Stores one uploaded image (the caller has checked it against the manifest).
 * - serial already stored with this hash → duplicate, nothing written (same batch twice, retry);
 * - serial stored with a different hash → conflict, never an overwrite (C17);
 * - otherwise: image to S3, sheet row UPLOADED, then the scan job. If the enqueue is lost the
 *   sweeper re-enqueues, because the row says UPLOADED.
 */
export async function storeSheet(db: Db, input: { batchId: string; hubId: string; serial: string; sha256: string; body: Buffer }): Promise<StoreResult> {
  const [existing] = await db.select().from(sheets).where(eq(sheets.serial, input.serial));
  if (existing) return existing.sha256 === input.sha256 ? { kind: 'duplicate', sheet: existing } : recordConflict(db, existing, input);

  const imageKey = imageKeyFor(input.serial, input.sha256);
  // Image first: if the insert then fails, an unreferenced object is harmless, and the key is
  // content-addressed, so a retry writes the same bytes to the same key.
  await s3.put(buckets.sheets, imageKey, input.body, 'image/svg+xml');
  const now = clock.nowIso();
  const [row] = await db
    .insert(sheets)
    .values({
      sheetId: randomUUID(), serial: input.serial, sha256: input.sha256, imageKey, batchId: input.batchId, hubId: input.hubId,
      status: 'UPLOADED', version: 1, uploadedAt: now, updatedAt: now,
    })
    .onConflictDoNothing({ target: sheets.serial })
    .returning();
  // Lost a race with a concurrent upload of the same serial: it exists now, so decide again.
  if (!row) return storeSheet(db, input);
  try {
    await enqueueScan(row.serial, row.sha256);
  } catch (err) {
    log.warn({ serial: row.serial, err: (err as Error).message }, 'scan enqueue failed; the sweeper will enqueue it');
  }
  return { kind: 'stored', sheet: row };
}

/** Best guess at whose sheet it is, for the conflict flag, when the worker has not read it yet. */
async function guessIdentity(existing: Sheet, newBody: Buffer): Promise<{ candidateId: string; shiftId: string } | null> {
  try {
    const old = parseSheetSvg(await s3.get(buckets.sheets, existing.imageKey));
    if (old.ok) return old.sheet;
  } catch {
    /* fall through to the new image */
  }
  const fresh = parseSheetSvg(newBody);
  return fresh.ok ? fresh.sheet : null;
}

async function recordConflict(db: Db, existing: Sheet, input: { batchId: string; serial: string; sha256: string; body: Buffer }): Promise<StoreResult> {
  const imageKey = imageKeyFor(input.serial, input.sha256);
  // Its own content-addressed key: the stored sheet's image is untouched.
  await s3.put(buckets.sheets, imageKey, input.body, 'image/svg+xml');
  const guess = existing.candidateId ? null : await guessIdentity(existing, input.body);
  return db.transaction(async (tx) => {
    const [c] = await tx
      .insert(sheetConflicts)
      .values({ serial: input.serial, batchId: input.batchId, existingSha: existing.sha256, newSha: input.sha256, imageKey, createdAt: clock.nowIso() })
      .onConflictDoNothing()
      .returning();
    const [cur] = await tx.select().from(sheets).where(eq(sheets.serial, input.serial)).for('update');
    if (!c) return { kind: 'conflict', sheet: cur, repeated: true }; // this exact conflicting image was already recorded and flagged
    // An absent candidate's sheet stays FLAGGED (not scored either way); the conflict is still recorded and announced.
    const keepStatus = cur.status === 'FLAGGED';
    const [s]: Sheet[] = await tx
      .update(sheets)
      .set({
        ...(keepStatus ? {} : { status: 'REVIEW' as const, flagReason: 'CONFLICT' as const }),
        candidateId: cur.candidateId ?? guess?.candidateId ?? null,
        shiftId: cur.shiftId ?? guess?.shiftId ?? null,
        version: sql`${sheets.version} + 1`,
        updatedAt: clock.nowIso(),
      })
      .where(eq(sheets.serial, input.serial))
      .returning();
    if (!keepStatus) await openReviewTask(tx, s.sheetId, 'CONFLICT');
    await emitFlagged(tx, s, 'CONFLICT');
    return { kind: 'conflict', sheet: s, repeated: false };
  });
}

// ─── Scan worker ───────────────────────────────────────────────────────────

export class CorruptSheetError extends Error {}

export type ScanOutcome = 'missing' | 'stale' | 'already-processed' | SheetStatus;

/**
 * Reads one stored sheet. Idempotent: only an UPLOADED sheet is read, and every move is a
 * conditional update, so a duplicate or redelivered job changes nothing and emits nothing.
 * A file that does not parse throws (BullMQ retries); on the final attempt it is quarantined
 * first, so one bad file never holds up the sheets behind it (S16).
 */
export async function processScanJob(db: Db, data: Pick<ScanJobData, 'serial' | 'sha256'>, attempt: { attempt: number; finalAttempt: boolean }): Promise<ScanOutcome> {
  const [sheet] = await db.select().from(sheets).where(eq(sheets.serial, data.serial));
  if (!sheet) return 'missing';
  if (sheet.sha256 !== data.sha256) return 'stale';
  if (sheet.status !== 'UPLOADED') return 'already-processed';

  const image = await s3.get(buckets.sheets, sheet.imageKey); // transient S3 errors: throw and retry
  const parsed = parseSheetSvg(image);
  if (!parsed.ok) {
    if (attempt.finalAttempt) await quarantineSheet(db, sheet, parsed.error, attempt.attempt);
    throw new CorruptSheetError(`sheet ${sheet.serial} unreadable file: ${parsed.error}`);
  }
  const p = parsed.sheet;
  return db.transaction(async (tx): Promise<ScanOutcome> => {
    // Machine could not read the marks, or the file names another serial: a person decides.
    if (!p.readable || p.serial !== sheet.serial) {
      const s = await transition(tx, sheet.serial, ['UPLOADED'], { status: 'REVIEW', flagReason: 'NEEDS_REVIEW', candidateId: p.candidateId, shiftId: p.shiftId, source: null });
      if (!s) return 'already-processed';
      await openReviewTask(tx, s.sheetId, 'UNREADABLE');
      await emitFlagged(tx, s, 'NEEDS_REVIEW');
      return 'REVIEW';
    }
    const s = await captureOrFlagAbsent(tx, sheet.serial, ['UPLOADED'], { candidateId: p.candidateId, shiftId: p.shiftId, responses: p.responses, source: 'MACHINE' });
    return s ? s.status : 'already-processed';
  });
}

async function quarantineSheet(db: Db, sheet: Sheet, error: string, attempts: number): Promise<void> {
  const done = await db.transaction(async (tx) => {
    const s = await transition(tx, sheet.serial, ['UPLOADED'], { status: 'QUARANTINED', flagReason: 'CORRUPT' });
    if (!s) return false;
    await tx.insert(quarantine).values({ serial: s.serial, sheetId: s.sheetId, sha256: s.sha256, error, attempts, createdAt: clock.nowIso() }).onConflictDoNothing();
    await emitFlagged(tx, s, 'CORRUPT');
    return true;
  });
  if (done) {
    await raiseAlert('corrupt-sheet', `Sheet ${sheet.serial} could not be read after ${attempts} attempts and was quarantined`, {
      serial: sheet.serial, sheetId: sheet.sheetId, batchId: sheet.batchId, hubId: sheet.hubId, error,
    });
  }
}

// ─── Manual review ─────────────────────────────────────────────────────────

/** A person's answers for a sheet in REVIEW → CAPTURED (source MANUAL), or FLAGGED if absent. */
export async function resolveReview(
  db: Db,
  sheetId: string,
  body: { responses: string; candidateId?: string; shiftId?: string },
  resolvedBy: string,
): Promise<Sheet> {
  const [sheet] = await db.select().from(sheets).where(eq(sheets.sheetId, sheetId));
  if (!sheet) throw new HttpError(404, 'not_found', 'No such sheet');
  if (sheet.status !== 'REVIEW') throw new HttpError(409, 'not_in_review', `Sheet is ${sheet.status}, not waiting for review`);
  // The reviewer reads the roll number off the image too, and may correct it.
  const candidateId = body.candidateId ?? sheet.candidateId;
  const shiftId = body.shiftId ?? sheet.shiftId;
  if (!candidateId || !shiftId) throw new HttpError(400, 'identity_needed', 'This sheet has no readable roll number or shift; enter them from the image');
  return db.transaction(async (tx) => {
    const s = await captureOrFlagAbsent(tx, sheet.serial, ['REVIEW'], { candidateId, shiftId, responses: body.responses, source: 'MANUAL' });
    if (!s) throw new HttpError(409, 'not_in_review', 'Someone else resolved this sheet first');
    await tx
      .update(reviewTasks)
      .set({ status: 'DONE', resolvedAt: clock.nowIso(), resolvedBy })
      .where(and(eq(reviewTasks.sheetId, sheetId), eq(reviewTasks.status, 'OPEN')));
    return s;
  });
}

// ─── Attendance ────────────────────────────────────────────────────────────

const chunks = <T>(a: T[], n = 1000): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/**
 * Applies a centre's attendance snapshot if its centreSeq is newer than the one we hold (C15);
 * an older or repeated sequence changes nothing. Then: absent candidates' captured sheets are
 * flagged ABSENT_WITH_SHEET; sheets flagged only for absence whose candidate the newer record
 * marks present are captured again (or sent to review if their serial has a conflict).
 */
export async function applyAttendance(tx: Db, p: AttendanceRecorded): Promise<{ applied: boolean; flagged: number; restored: number }> {
  await lockShift(tx, p.shiftId, 'exclusive');
  const now = clock.nowIso();
  const won = await tx
    .insert(attendanceBatches)
    .values({ centreId: p.centreId, shiftId: p.shiftId, centreSeq: p.centreSeq, recordedAt: now })
    .onConflictDoUpdate({
      target: [attendanceBatches.centreId, attendanceBatches.shiftId],
      set: { centreSeq: p.centreSeq, recordedAt: now },
      setWhere: sql`${attendanceBatches.centreSeq} < ${p.centreSeq}`,
    })
    .returning();
  if (!won.length) return { applied: false, flagged: 0, restored: 0 };

  const latest = new Map(p.records.map((r) => [r.candidateId, r.present])); // a repeated id: the last entry wins
  await tx.delete(attendance).where(and(eq(attendance.centreId, p.centreId), eq(attendance.shiftId, p.shiftId)));
  for (const part of chunks([...latest])) {
    await tx
      .insert(attendance)
      .values(part.map(([candidateId, present]) => ({ candidateId, shiftId: p.shiftId, centreId: p.centreId, present, centreSeq: p.centreSeq })))
      .onConflictDoUpdate({
        target: [attendance.candidateId, attendance.shiftId],
        set: { centreId: sql`excluded.centre_id`, present: sql`excluded.present`, centreSeq: sql`excluded.centre_seq` },
      });
  }

  let flagged = 0;
  let restored = 0;
  const absentIds = [...latest].filter(([, present]) => !present).map(([id]) => id);
  const presentIds = [...latest].filter(([, present]) => present).map(([id]) => id);
  for (const part of chunks(absentIds)) {
    const captured = await tx.select().from(sheets).where(and(inArray(sheets.candidateId, part), eq(sheets.shiftId, p.shiftId), eq(sheets.status, 'CAPTURED')));
    for (const c of captured) {
      const s = await transition(tx, c.serial, ['CAPTURED'], { status: 'FLAGGED', flagReason: 'ABSENT_WITH_SHEET' });
      if (s) {
        await emitFlagged(tx, s, 'ABSENT_WITH_SHEET');
        flagged++;
      }
    }
  }
  for (const part of chunks(presentIds)) {
    const held = await tx
      .select()
      .from(sheets)
      .where(and(inArray(sheets.candidateId, part), eq(sheets.shiftId, p.shiftId), eq(sheets.status, 'FLAGGED'), eq(sheets.flagReason, 'ABSENT_WITH_SHEET')));
    for (const h of held) {
      const [conflict] = await tx.select({ id: sheetConflicts.id }).from(sheetConflicts).where(eq(sheetConflicts.serial, h.serial)).limit(1);
      if (conflict || !h.responses) {
        const reason = conflict ? 'CONFLICT' : 'NEEDS_REVIEW';
        const s = await transition(tx, h.serial, ['FLAGGED'], { status: 'REVIEW', flagReason: reason });
        if (s) {
          await openReviewTask(tx, s.sheetId, conflict ? 'CONFLICT' : 'UNREADABLE');
          await emitFlagged(tx, s, reason);
        }
        continue;
      }
      const s = await transition(tx, h.serial, ['FLAGGED'], { status: 'CAPTURED', flagReason: null });
      if (s) {
        await emitCaptured(tx, s);
        restored++;
      }
    }
  }
  return { applied: true, flagged, restored };
}
