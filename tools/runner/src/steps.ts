// Idempotent building blocks: each brings the live system to a state if it is not there yet, so
// any scenario can run on its own or after the others (`all`).
import type { Api } from './client';
import type { Ctx } from './context';
import { candidateResponses, finalKey, provisionalKey, SHIFTS } from '../../seed/src/world';

export const sheetSerial = (candidateId: string) => `SH-${candidateId}`;

export async function latestRun(api: Api, kind = 'FULL'): Promise<any | undefined> {
  const res = await api.get<any>('exam-ops', '/allocation/runs');
  const runs: any[] = res.runs ?? [];
  return runs.find((r) => r.kind === kind); // newest first
}

export async function waitAllConfirmedInExamOps(ctx: Ctx): Promise<number> {
  const ops = ctx.ops;
  const stats = await ops.get<Record<string, number>>('registration', '/internal/stats');
  const expected = stats.CONFIRMED ?? 0;
  return ctx.waitFor(`exam-ops to know all ${expected} confirmed candidates`, async () => {
    const s = await ops.get<any>('exam-ops', '/stats');
    return (s.candidates ?? 0) >= expected ? expected : false;
  }, { timeoutMs: 300_000, intervalMs: 2000 });
}

export async function runAllocation(ctx: Ctx): Promise<any> {
  const controller = await ctx.as('controller');
  const started = await controller.post<any>('exam-ops', '/allocation/runs', {});
  const runId = started.run.id;
  return ctx.waitFor(`allocation run ${runId}`, async () => {
    const run = await controller.get<any>('exam-ops', `/allocation/runs/${runId}`);
    if (run.status === 'FAILED') throw new Error(`run failed: ${run.failureReason}`);
    return run.status === 'COMPLETED' ? run : false;
  }, { timeoutMs: 300_000, intervalMs: 1000 });
}

export async function ensureAllocated(ctx: Ctx): Promise<any> {
  const controller = await ctx.as('controller');
  const last = await latestRun(controller);
  if (last?.status === 'COMPLETED') return last;
  await waitAllConfirmedInExamOps(ctx);
  return runAllocation(ctx);
}

/** Seat events travel to admit-cards asynchronously: wait until it has seen every seat. */
export async function waitCardsKnowSeats(ctx: Ctx): Promise<number> {
  const controller = await ctx.as('controller');
  const want = (await controller.get<any>('exam-ops', '/stats')).seated;
  return ctx.waitFor(`admit-cards to know all ${want} seats`, async () => {
    const s = await controller.get<any>('admit-cards', '/stats');
    return s.seated >= want ? s.seated : false;
  }, { timeoutMs: 300_000, intervalMs: 2000 });
}

export async function startCardRun(ctx: Ctx): Promise<string> {
  await waitCardsKnowSeats(ctx);
  const controller = await ctx.as('controller');
  const run = await controller.post<any>('admit-cards', '/runs', {});
  return run.runId ?? run.id;
}

export async function waitCardRun(ctx: Ctx, runId: string, timeoutMs = 900_000): Promise<any> {
  const controller = await ctx.as('controller');
  return ctx.waitFor(`admit-card run ${runId}`, async () => {
    const r = await controller.get<any>('admit-cards', `/runs/${runId}`);
    ctx.log(`card run ${r.counts?.done}/${r.counts?.total}`);
    return r.status === 'COMPLETED' ? r : false;
  }, { timeoutMs, intervalMs: 5000 });
}

export async function ensureCards(ctx: Ctx): Promise<void> {
  await ensureAllocated(ctx);
  const controller = await ctx.as('controller');
  const res = await controller.get<any>('admit-cards', '/runs');
  const runs: any[] = Array.isArray(res) ? res : (res.runs ?? []);
  const done = runs.find((r) => r.status === 'COMPLETED');
  const running = runs.find((r) => r.status === 'RUNNING');
  if (running) await waitCardRun(ctx, running.id ?? running.runId);
  else if (!done) await waitCardRun(ctx, await startCardRun(ctx));
}

/** All seated candidates with their shift, from exam-ops. */
export async function seatedCandidates(ctx: Ctx): Promise<Array<{ candidateId: string; shiftId: string; centreId: string }>> {
  const controller = await ctx.as('controller');
  const out: Array<{ candidateId: string; shiftId: string; centreId: string }> = [];
  let after = '';
  for (;;) {
    const page = await controller.get<any>('exam-ops', `/seats?occupied=true&limit=5000&after=${encodeURIComponent(after)}`);
    const rows: any[] = page.seats ?? page;
    if (!rows.length) break;
    for (const r of rows) out.push({ candidateId: r.candidateId, shiftId: r.shiftId, centreId: r.centreId });
    after = rows[rows.length - 1].candidateId;
    if (rows.length < 5000) break;
  }
  return out;
}

export async function ensureProvisionalKeys(ctx: Ctx): Promise<void> {
  const expert = await ctx.as('expert');
  for (const shiftId of SHIFTS) {
    const existing = await expert.get<any>('scoring', `/keys/${shiftId}`).catch(() => null);
    if (existing && (existing.provisional || existing.version || existing.entries)) continue;
    await expert.post('scoring', '/keys', { shiftId, status: 'PROVISIONAL', entries: provisionalKey(shiftId, ctx.seed) });
  }
}

export async function publishFinalKeys(ctx: Ctx, shifts: readonly string[] = SHIFTS): Promise<void> {
  const expert = await ctx.as('expert');
  for (const shiftId of shifts) {
    const existing = await expert.get<any>('scoring', `/keys/${shiftId}`).catch(() => null);
    if (existing?.final || existing?.status === 'FINAL') continue;
    await expert.post('scoring', '/keys', { shiftId, status: 'FINAL', entries: finalKey(shiftId, ctx.seed) });
  }
}

export interface SheetPlan {
  serial: string;
  candidateId: string;
  shiftId: string;
  responses: string;
  readable?: boolean;
  corrupt?: boolean;
}

export function planSheets(ctx: Ctx, seated: Array<{ candidateId: string; shiftId: string }>): SheetPlan[] {
  return seated.map((s) => ({ serial: sheetSerial(s.candidateId), candidateId: s.candidateId, shiftId: s.shiftId, responses: candidateResponses(s.candidateId, s.shiftId, ctx.seed) }));
}

/** Uploads sheets through the hub simulator in batches of `batchSize`. */
export async function uploadThroughHub(ctx: Ctx, batchPrefix: string, sheets: SheetPlan[], opts: { batchSize?: number; breakAtPct?: number; uploadTwice?: boolean } = {}): Promise<string[]> {
  const size = opts.batchSize ?? 500;
  const ids: string[] = [];
  for (let i = 0; i < sheets.length; i += size) {
    const batchId = `${batchPrefix}-${String(i / size + 1).padStart(4, '0')}`;
    await ctx.ops.post('sim:hub', '/run', { batchId, sheets: sheets.slice(i, i + size), breakAtPct: opts.breakAtPct, uploadTwice: opts.uploadTwice });
    ids.push(batchId);
  }
  return ids;
}

export async function scanningStats(ctx: Ctx): Promise<Record<string, number>> {
  const s = await ctx.ops.get<any>('scanning', '/sheets/stats');
  return s.byStatus ?? s;
}
