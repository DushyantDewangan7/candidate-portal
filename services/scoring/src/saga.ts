import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { queues } from '@ph/contracts';
import { scoreSheet } from '@ph/domain';
import { clock, currentTraceId, faults, queue, raiseAlert, type Db } from '@ph/platform';
import { answerKeys, rescoringChunks, rescoringRuns, sheetScores, sheets } from './schema';

/**
 * Rescoring saga (S10, S11). A new key version writes a run and its chunks (1000 sheets each) in
 * the key's own transaction; BullMQ jobs carry only (runId, chunkNo). Scores are inserted with
 * ON CONFLICT DO NOTHING on (sheet_id, key_version_id), so a crashed worker's chunk can simply run
 * again. Marking the chunk done and bumping the run's counter happen in one transaction, guarded
 * by the chunk's status, so a redelivered chunk never counts twice.
 */
export const CHUNK_SIZE = 1000;
/** Scores are written in small multi-row inserts; the crash tick still runs once per sheet. */
const SCORE_BATCH = 100;
export const SCORING_WORKER = 'scoring-worker';

export const chunkJobId = (runId: string, chunkNo: number) => `rescore-${runId}-${chunkNo}`;

export interface ChunkJob {
  runId: string;
  chunkNo: number;
  traceId?: string;
}

export async function createRun(tx: Db, shiftId: string, keyVersionId: string): Promise<{ id: string; totalChunks: number }> {
  const ids = (
    await tx
      .select({ id: sheets.sheetId })
      .from(sheets)
      .where(and(eq(sheets.shiftId, shiftId), eq(sheets.status, 'ACTIVE')))
      .orderBy(asc(sheets.sheetId))
  ).map((r) => r.id);
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) chunks.push(ids.slice(i, i + CHUNK_SIZE));
  const id = randomUUID();
  const now = clock.nowIso();
  await tx.insert(rescoringRuns).values({
    id, shiftId, keyVersionId, status: chunks.length ? 'RUNNING' : 'DONE', totalSheets: ids.length,
    totalChunks: chunks.length, doneChunks: 0, createdAt: now, finishedAt: chunks.length ? null : now,
  });
  if (chunks.length) {
    await tx.insert(rescoringChunks).values(chunks.map((sheetIds, chunkNo) => ({ runId: id, chunkNo, sheetIds, status: 'PENDING' as const })));
  }
  return { id, totalChunks: chunks.length };
}

/** Called after the key's transaction commits. The sweeper re-adds anything lost in between. */
export async function enqueueChunks(runId: string, chunkNos: number[]): Promise<void> {
  if (chunkNos.length === 0) return;
  const traceId = currentTraceId();
  await queue(queues.scoringChunk).addBulk(
    chunkNos.map((chunkNo) => ({ name: 'rescore', data: { runId, chunkNo, traceId }, opts: { jobId: chunkJobId(runId, chunkNo) } })),
  );
}

/**
 * Scores one chunk. `tick` runs after each sheet (default: the `scoring-worker` crash switch,
 * which can kill the process mid-chunk); a throw or a crash leaves the chunk PENDING, and the
 * rerun skips every sheet already scored.
 */
export async function processChunk(
  db: Db,
  job: Pick<ChunkJob, 'runId' | 'chunkNo'>,
  opts: { tick?: () => Promise<void> } = {},
): Promise<'done' | 'already-done'> {
  const tick = opts.tick ?? (() => faults.tick(SCORING_WORKER));
  const [chunk] = await db
    .select()
    .from(rescoringChunks)
    .where(and(eq(rescoringChunks.runId, job.runId), eq(rescoringChunks.chunkNo, job.chunkNo)));
  if (!chunk) throw new Error(`Unknown rescoring chunk ${job.runId}/${job.chunkNo}`);
  if (chunk.status === 'DONE') return 'already-done';
  const [run] = await db.select().from(rescoringRuns).where(eq(rescoringRuns.id, job.runId));
  const [key] = await db.select().from(answerKeys).where(eq(answerKeys.id, run.keyVersionId));
  const rows = chunk.sheetIds.length
    ? await db
        .select({ sheetId: sheets.sheetId, status: sheets.status, responses: sheets.responses })
        .from(sheets)
        .where(inArray(sheets.sheetId, chunk.sheetIds))
        .orderBy(asc(sheets.sheetId))
    : [];
  for (let i = 0; i < rows.length; i += SCORE_BATCH) {
    const batch = rows.slice(i, i + SCORE_BATCH);
    const now = clock.nowIso();
    // A sheet flagged since the run started is skipped; one re-activated later is scored by its handler.
    const values = batch
      .filter((s) => s.status === 'ACTIVE' && s.responses)
      .map((s) => ({ sheetId: s.sheetId, keyVersionId: key.id, ...scoreSheet(s.responses!, key.entries), scoredBy: 'RESCORE' as const, scoredAt: now }));
    if (values.length) await db.insert(sheetScores).values(values).onConflictDoNothing();
    for (let j = 0; j < batch.length; j++) await tick();
  }
  return db.transaction(async (tx) => {
    const flipped = await tx
      .update(rescoringChunks)
      .set({ status: 'DONE', doneAt: clock.nowIso(), attempts: sql`${rescoringChunks.attempts} + 1` })
      .where(and(eq(rescoringChunks.runId, job.runId), eq(rescoringChunks.chunkNo, job.chunkNo), ne(rescoringChunks.status, 'DONE')))
      .returning();
    if (flipped.length === 0) return 'already-done' as const;
    await tx.execute(sql`
      update rescoring_runs r set
        done_chunks = r.done_chunks + 1,
        status = case
          when r.done_chunks + 1 >= r.total_chunks then 'DONE'
          when exists (select 1 from rescoring_chunks c where c.run_id = r.id and c.status = 'FAILED') then 'STALLED'
          else 'RUNNING' end,
        finished_at = case when r.done_chunks + 1 >= r.total_chunks then ${clock.nowIso()}::timestamptz else r.finished_at end
      where r.id = ${job.runId}`);
    return 'done' as const;
  });
}

/** A chunk that exhausted its retries: the run is STALLED, ops is alerted, and publication is blocked. */
export async function markChunkFailed(db: Db, runId: string, chunkNo: number, error: string): Promise<boolean> {
  const flipped = await db.transaction(async (tx) => {
    const rows = await tx
      .update(rescoringChunks)
      .set({ status: 'FAILED', lastError: error.slice(0, 500) })
      .where(and(eq(rescoringChunks.runId, runId), eq(rescoringChunks.chunkNo, chunkNo), ne(rescoringChunks.status, 'DONE')))
      .returning();
    if (rows.length === 0) return false;
    await tx.update(rescoringRuns).set({ status: 'STALLED' }).where(and(eq(rescoringRuns.id, runId), ne(rescoringRuns.status, 'DONE')));
    return true;
  });
  if (flipped) await raiseAlert('scoring.rescore-stalled', `Rescoring chunk ${chunkNo} of run ${runId} failed after all retries; publication is blocked`, { runId, chunkNo, error });
  return flipped;
}

/** The worker's job function: on the last attempt a failure stalls the run before it is rethrown. */
export async function runChunkJob(
  db: Db,
  job: { data: ChunkJob; attemptsMade: number; opts: { attempts?: number } },
  opts: { tick?: () => Promise<void> } = {},
): Promise<'done' | 'already-done'> {
  try {
    return await processChunk(db, job.data, opts);
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) await markChunkFailed(db, job.data.runId, job.data.chunkNo, message);
    else {
      await db
        .update(rescoringChunks)
        .set({ attempts: job.attemptsMade + 1, lastError: message.slice(0, 500) })
        .where(and(eq(rescoringChunks.runId, job.data.runId), eq(rescoringChunks.chunkNo, job.data.chunkNo)));
    }
    throw err;
  }
}

/**
 * Every few seconds: a PENDING chunk with no job (the process died between commit and enqueue)
 * is enqueued again; one whose job is in the failed set (it crashed on its last attempt, so the
 * job function never saw the error) stalls its run.
 */
export async function sweepChunks(db: Db): Promise<{ enqueued: number; failed: number }> {
  const pending = await db
    .select({ runId: rescoringChunks.runId, chunkNo: rescoringChunks.chunkNo })
    .from(rescoringChunks)
    .innerJoin(rescoringRuns, eq(rescoringRuns.id, rescoringChunks.runId))
    .where(and(eq(rescoringChunks.status, 'PENDING'), inArray(rescoringRuns.status, ['RUNNING', 'STALLED'])))
    .limit(5000);
  const q = queue(queues.scoringChunk);
  const missing = new Map<string, number[]>();
  let failed = 0;
  for (const c of pending) {
    const job = await q.getJob(chunkJobId(c.runId, c.chunkNo));
    if (!job) missing.set(c.runId, [...(missing.get(c.runId) ?? []), c.chunkNo]);
    else if ((await job.getState()) === 'failed') {
      if (await markChunkFailed(db, c.runId, c.chunkNo, job.failedReason ?? 'job failed')) failed++;
    }
  }
  let enqueued = 0;
  for (const [runId, chunkNos] of missing) {
    await enqueueChunks(runId, chunkNos);
    enqueued += chunkNos.length;
  }
  return { enqueued, failed };
}
