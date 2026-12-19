import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { queues } from '@ph/contracts';
import { appendEvent, clock, currentTraceId, faults, HttpError, intEnv, queue, type Db } from '@ph/platform';
import { runs, tasks } from './schema';
import { enqueueUrgent, ensureJob, generateCard, type GenerateHooks } from './core';

export type Run = typeof runs.$inferSelect;

export interface ChunkJob {
  runId: string;
  chunkNo: number;
  candidateIds: string[];
  traceId: string;
}

export interface ChunkHooks {
  generate?: GenerateHooks;
  /** Runs after each candidate's card is committed (tests throw here to simulate a kill). */
  afterCandidate?: (index: number, candidateId: string) => Promise<void> | void;
}

export const chunkJobId = (runId: string, chunkNo: number) => `run-${runId}-chunk-${chunkNo}`;
const rowsOf = (res: unknown) => (res as any).rows as any[];

/** Every confirmed candidate with a seat whose ISSUED card (if any) is not from their current photo and seat. */
const needsCardSql = sql`
  c.seat_version > 0 and c.name is not null and c.photo_key is not null
  and not exists (
    select 1 from cards k
    where k.candidate_id = c.candidate_id and k.status = 'ISSUED'
      and k.photo_version = c.photo_version and k.seat_version = c.seat_version)`;

/**
 * Starts a bulk run: the run row, one task row per candidate who needs a card, and the first
 * progress event, in one transaction; then chunk jobs of `chunkSize` ids. If this process dies
 * before the jobs are added, the sweeper adds them (it reads the task rows, not the queue).
 */
export async function createRun(db: Db, opts: { chunkSize?: number; requestedBy?: string } = {}): Promise<Run> {
  const chunkSize = opts.chunkSize ?? intEnv('ADMIT_CARD_CHUNK_SIZE', 200);
  const run = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('admit-cards:create-run'))`);
    const [running] = await tx.select({ id: runs.id }).from(runs).where(eq(runs.status, 'RUNNING'));
    if (running) throw new HttpError(409, 'run_in_progress', 'A card generation run is already in progress', { runId: running.id });
    const id = randomUUID();
    const now = clock.nowIso();
    await tx.insert(runs).values({ id, status: 'RUNNING', total: 0, done: 0, chunkSize, chunks: 0, progressSeq: 1, requestedBy: opts.requestedBy ?? null, createdAt: now });
    await tx.execute(sql`
      insert into tasks (run_id, candidate_id, chunk_no, status)
      select ${id}::uuid, c.candidate_id, ((row_number() over (order by c.candidate_id)) - 1) / ${chunkSize}::int, 'PENDING'
      from candidates c where ${needsCardSql}`);
    const [{ total, chunks }] = rowsOf(await tx.execute(sql`select count(*)::int as total, coalesce(max(chunk_no) + 1, 0)::int as chunks from tasks where run_id = ${id}::uuid`));
    const [row] = await tx
      .update(runs)
      .set({ total, chunks, ...(total === 0 ? { status: 'COMPLETED' as const, completedAt: now } : {}) })
      .where(eq(runs.id, id))
      .returning();
    await appendEvent(tx, { type: 'AdmitCardRunProgress', aggregateId: `run:${id}`, aggregateVersion: 1, payload: { runId: id, total, done: 0 } });
    return row;
  });
  await enqueueRunChunks(db, run.id);
  return run;
}

/** Adds a chunk job for every chunk that still has pending tasks. The job id dedupes repeats. */
export async function enqueueRunChunks(db: Db, runId: string): Promise<{ added: number; live: number; deadLetters: number }> {
  const chunks = rowsOf(
    await db.execute(sql`
      select chunk_no, array_agg(candidate_id order by candidate_id) as ids
      from tasks where run_id = ${runId}::uuid and status = 'PENDING'
      group by chunk_no order by chunk_no`),
  );
  const out = { added: 0, live: 0, deadLetters: 0 };
  const q = queue(queues.admitCardBulk);
  for (const ch of chunks) {
    const data: ChunkJob = { runId, chunkNo: Number(ch.chunk_no), candidateIds: ch.ids, traceId: currentTraceId() };
    const r = await ensureJob(q, 'chunk', chunkJobId(runId, data.chunkNo), data);
    if (r === 'added') out.added++;
    else if (r === 'live') out.live++;
    else out.deadLetters++;
  }
  return out;
}

/**
 * Bulk queue: one chunk of up to 200 candidates. Each candidate is its own transaction (card +
 * task DONE together), so a worker killed half-way leaves a clean prefix done; BullMQ redelivers
 * the chunk and the done ones are skipped. Progress is written after the chunk.
 */
export async function processChunk(db: Db, job: ChunkJob, hooks: ChunkHooks = {}) {
  const pendingRows = await db
    .select({ candidateId: tasks.candidateId })
    .from(tasks)
    .where(and(eq(tasks.runId, job.runId), inArray(tasks.candidateId, job.candidateIds), eq(tasks.status, 'PENDING')));
  const pending = new Set(pendingRows.map((r) => r.candidateId));
  let generated = 0;
  let unchanged = 0;
  const failed: string[] = [];
  for (const [i, candidateId] of job.candidateIds.entries()) {
    if (!pending.has(candidateId)) continue;
    const r = await generateCard(db, candidateId, { runId: job.runId, hooks: hooks.generate });
    if (r.outcome === 'ISSUED') generated++;
    else if (r.outcome === 'UNCHANGED') unchanged++;
    else failed.push(`${candidateId}:${r.outcome}`);
    await faults.tick('admit-card-worker');
    await hooks.afterCandidate?.(i, candidateId);
  }
  const progress = await updateRunProgress(db, job.runId);
  // Retry later (and dead-letter after 5 attempts): the rest of the chunk is already saved.
  if (failed.length) throw new Error(`chunk ${job.chunkNo} of run ${job.runId}: ${failed.length} candidates not ready (${failed.slice(0, 5).join(', ')})`);
  return { generated, unchanged, skipped: job.candidateIds.length - pending.size, ...progress };
}

/** Recounts done tasks under the run lock and announces it; completes the run when nothing is left. */
export async function updateRunProgress(db: Db, runId: string): Promise<{ total: number; done: number; status: string }> {
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
    if (!run) throw new Error(`unknown run ${runId}`);
    const [{ done }] = rowsOf(await tx.execute(sql`select count(*)::int as done from tasks where run_id = ${runId}::uuid and status = 'DONE'`));
    if (run.status === 'COMPLETED' && done === run.done) return { total: run.total, done, status: run.status };
    const completed = done >= run.total;
    const seq = run.progressSeq + 1;
    await tx
      .update(runs)
      .set({ done, progressSeq: seq, ...(completed && run.status !== 'COMPLETED' ? { status: 'COMPLETED' as const, completedAt: clock.nowIso() } : {}) })
      .where(eq(runs.id, runId));
    await appendEvent(tx, { type: 'AdmitCardRunProgress', aggregateId: `run:${runId}`, aggregateVersion: seq, payload: { runId, total: run.total, done } });
    return { total: run.total, done, status: completed ? 'COMPLETED' : run.status };
  });
}

/** Counts, gaps (done but no current card) and duplicates for one run. */
export async function runSummary(db: Db, runId: string) {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run) return null;
  const [c] = rowsOf(
    await db.execute(sql`
      select
        count(*) filter (where t.status = 'PENDING')::int as pending,
        count(*) filter (where t.status = 'DONE')::int as done,
        count(*) filter (where t.status = 'DONE' and not exists (
          select 1 from cards k join candidates c on c.candidate_id = k.candidate_id
          where k.candidate_id = t.candidate_id and k.status = 'ISSUED'
            and k.photo_version = c.photo_version and k.seat_version = c.seat_version))::int as gaps,
        count(distinct t.chunk_no) filter (where t.status = 'PENDING')::int as pending_chunks
      from tasks t where t.run_id = ${runId}::uuid`),
  );
  const [d] = rowsOf(
    await db.execute(sql`
      select
        (select count(*) from (
          select k.candidate_id from cards k join tasks t on t.candidate_id = k.candidate_id and t.run_id = ${runId}::uuid
          group by k.candidate_id, k.version having count(*) > 1) x)::int as duplicate_versions,
        (select count(*) from (
          select k.candidate_id from cards k join tasks t on t.candidate_id = k.candidate_id and t.run_id = ${runId}::uuid
          where k.status = 'ISSUED' group by k.candidate_id having count(*) > 1) y)::int as multiple_issued,
        (select count(*) from cards where run_id = ${runId}::uuid)::int as cards_printed`),
  );
  return {
    ...run,
    counts: { total: run.total, done: c.done, pending: c.pending, pendingChunks: c.pending_chunks, cardsPrinted: d.cards_printed },
    gaps: c.gaps,
    duplicates: d.duplicate_versions + d.multiple_issued,
  };
}

export async function listRuns(db: Db, limit = 50) {
  return db.select().from(runs).orderBy(desc(runs.createdAt)).limit(limit);
}

/**
 * Every 30 s: puts back any work whose job is gone (process died before enqueueing, Redis lost
 * the job, a completed job left tasks behind), finishes runs whose last progress write was lost,
 * and re-asks for reissues of revoked cards that have no successor. Safe to run anywhere, any
 * number of times: job ids dedupe.
 */
export async function sweep(db: Db) {
  const out = { chunksAdded: 0, runsFinished: 0, reissuesAdded: 0 };
  const running = await db.select({ id: runs.id }).from(runs).where(eq(runs.status, 'RUNNING'));
  for (const r of running) {
    const e = await enqueueRunChunks(db, r.id);
    out.chunksAdded += e.added;
    const [{ pending }] = rowsOf(await db.execute(sql`select count(*)::int as pending from tasks where run_id = ${r.id}::uuid and status = 'PENDING'`));
    if (pending === 0) {
      const p = await updateRunProgress(db, r.id);
      if (p.status === 'COMPLETED') out.runsFinished++;
    }
  }
  const orphans = rowsOf(
    await db.execute(sql`
      select c.candidate_id, c.photo_version, c.seat_version from candidates c
      where c.seat_version > 0
        and exists (select 1 from cards k where k.candidate_id = c.candidate_id and k.status = 'REVOKED')
        and not exists (select 1 from cards k where k.candidate_id = c.candidate_id and k.status = 'ISSUED')
        and not exists (select 1 from tasks t join runs r on r.id = t.run_id
                        where t.candidate_id = c.candidate_id and t.status = 'PENDING' and r.status = 'RUNNING')
      limit 5000`),
  );
  for (const o of orphans) {
    if ((await enqueueUrgent(o.candidate_id, Number(o.photo_version), Number(o.seat_version))) === 'added') out.reissuesAdded++;
  }
  return out;
}
