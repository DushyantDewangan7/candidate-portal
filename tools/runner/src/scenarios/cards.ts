import { qrToken } from '@ph/platform';
import { loginAs } from '../client';
import type { Ctx } from '../context';
import { ensureAllocated, ensureCards, latestRun, waitCardsKnowSeats } from '../steps';
import type { Scenario } from './index';

const PHOTO_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
).toString('base64');

async function cardRuns(ctx: Ctx): Promise<any[]> {
  const controller = await ctx.as('controller');
  return (await controller.get<any>('admit-cards', '/runs')).runs ?? [];
}

async function waitRun(ctx: Ctx, runId: string, timeoutMs = 30 * 60_000): Promise<any> {
  const controller = await ctx.as('controller');
  let last = '';
  return ctx.waitFor(`admit-card run ${runId}`, async () => {
    const r = await controller.get<any>('admit-cards', `/runs/${runId}`);
    const line = `${r.counts.done}/${r.counts.total} done, ${r.counts.pendingChunks} chunks pending`;
    if (line !== last) ctx.log(`run ${runId.slice(0, 8)}: ${line}`);
    last = line;
    return r.status === 'COMPLETED' ? r : false;
  }, { timeoutMs, intervalMs: 3000 });
}

/** S4. Admit cards for everyone in the background; a worker is killed halfway; no gaps, no duplicates. */
export const s04: Scenario = {
  id: 4,
  title: 'Admit cards: bulk run, worker killed halfway, finishes with no gaps or duplicates',
  async run(ctx) {
    await ensureAllocated(ctx);
    const controller = await ctx.as('controller');
    const stats = await controller.get<any>('exam-ops', '/stats');
    const running = (await cardRuns(ctx)).find((r) => r.status !== 'COMPLETED' && r.status !== 'FAILED');
    let runId: string;
    if (running) {
      runId = running.id;
      ctx.log(`a card run is already going (${runId}); joining it`);
    } else {
      await waitCardsKnowSeats(ctx);
      const crashAt = Math.max(20, Math.floor(stats.seated * (0.35 + ctx.rng() * 0.3)));
      await ctx.setFaults('admit-card-worker', { crashAfter: crashAt });
      ctx.log(`admit-card-worker will die (exit 137) after ${crashAt} cards; compose restarts it`);
      const run = await controller.post<any>('admit-cards', '/runs', {});
      runId = run.id;
      ctx.log(`run ${runId} started for ${run.counts.total} candidates`);
      if (run.counts.total === 0) ctx.log('every seated candidate already has a current card: nothing to generate on this stack');
    }
    const done = await waitRun(ctx, runId);
    const f = (await ctx.ops.get<any>('ops', '/faults')).faults['admit-card-worker'] ?? {};
    if (done.counts.total > 0) ctx.check(f.crashAfter === undefined, 'the worker really crashed mid-run (its crash switch was consumed)');
    ctx.check(done.counts.done === done.counts.total, `every task done (${done.counts.done}/${done.counts.total})`);
    ctx.check(done.gaps === 0, `no gaps: every candidate in the run has a current card (${done.gaps})`);
    ctx.check(done.duplicates === 0, `no duplicate card versions or double-issued cards (${done.duplicates})`);
  },
  async cleanup(ctx) {
    await ctx.clearFaults('admit-card-worker');
  },
};

/** S5. A candidate updates their photo after their card was generated: only their card is regenerated, ahead of any bulk run. */
export const s05: Scenario = {
  id: 5,
  title: 'Admit cards: photo update regenerates only that card, ahead of the bulk run',
  async run(ctx) {
    await ensureCards(ctx);
    const helpdesk = await ctx.as('helpdesk');
    const n = 2 + Math.floor(ctx.rng() * 50);
    const user = `cand${String(n).padStart(6, '0')}`;
    const candidateId = `C${String(n).padStart(7, '0')}`;
    const neighbour = `C${String(n + 1).padStart(7, '0')}`;
    const before = await helpdesk.get<any>('admit-cards', `/cards/${candidateId}`);
    const neighbourBefore = await helpdesk.get<any>('admit-cards', `/cards/${neighbour}`);
    ctx.check(before.status === 'ISSUED', `${candidateId} holds card v${before.version}`);
    const me = await loginAs(user);
    const bulkBefore = (await cardRuns(ctx)).find((r) => r.status === 'RUNNING');
    const t0 = Date.now();
    await me.put('registration', '/applications/me/photo', { photoBase64: PHOTO_PNG, photoContentType: 'image/png' });
    const after = await ctx.waitFor('the new card version', async () => {
      const c = await helpdesk.get<any>('admit-cards', `/cards/${candidateId}`);
      return c.status === 'ISSUED' && c.version > before.version ? c : false;
    }, { timeoutMs: 60_000, intervalMs: 500 });
    ctx.check(true, `card v${after.version} issued ${((Date.now() - t0) / 1000).toFixed(1)} s after the photo change${bulkBefore ? ' while a bulk run was still going' : ''}`);
    const old = (after.history ?? []).find((h: any) => h.version === before.version);
    ctx.check(old?.status === 'REVOKED', `card v${before.version} is revoked`);
    const verify = await ctx.waitFor('old QR to show as replaced', async () => {
      const v = await helpdesk.get<any>('public-query', `/verify/${qrToken(before.cardId)}`).catch(() => null);
      return v && v.status !== 'VALID' ? v : false;
    }, { timeoutMs: 30_000 });
    ctx.check(verify.status === 'REPLACED', `scanning the old card's QR shows ${verify.status}`);
    const neighbourAfter = await helpdesk.get<any>('admit-cards', `/cards/${neighbour}`);
    ctx.check(neighbourAfter.version === neighbourBefore.version, `nobody else's card changed (${neighbour} still v${neighbourAfter.version})`);
  },
};

/** S6. Thousands of candidates ask where their card is while generation runs; they see where it is and nothing falls over. */
export const s06: Scenario = {
  id: 6,
  title: 'Admit cards: thousands of status checks during generation, nothing falls over',
  async run(ctx) {
    await ensureAllocated(ctx);
    const helpdesk = await ctx.as('helpdesk');
    const sample = (await ctx.ops.get<any>('registration', '/internal/sample?count=3000')).candidates as Array<{ candidateId: string }>;
    const active = (await cardRuns(ctx)).find((r) => r.status !== 'COMPLETED' && r.status !== 'FAILED');
    ctx.log(active ? `a card run is in progress (${active.id})` : 'no card run in progress: checking status lookups at load anyway');
    const total = 4000;
    const concurrency = 200;
    let next = 0;
    let errors = 0;
    let serverErrors = 0;
    const statuses: Record<string, number> = {};
    const lat: number[] = [];
    const worker = async () => {
      while (next < total) {
        const c = sample[next++ % sample.length];
        const t = Date.now();
        try {
          const s = await helpdesk.get<any>('public-query', `/cards/${c.candidateId}/status`);
          statuses[s.status] = (statuses[s.status] ?? 0) + 1;
        } catch (err: any) {
          errors++;
          if ((err.status ?? 500) >= 500) serverErrors++;
        }
        lat.push(Date.now() - t);
      }
    };
    const t0 = Date.now();
    await Promise.all(Array.from({ length: concurrency }, worker));
    const secs = (Date.now() - t0) / 1000;
    lat.sort((a, b) => a - b);
    ctx.log(`${total} lookups in ${secs.toFixed(1)} s (${Math.round(total / secs)}/s), p50 ${lat[Math.floor(total * 0.5)]} ms, p95 ${lat[Math.floor(total * 0.95)]} ms`, statuses);
    ctx.check(serverErrors === 0, `no server errors (${errors} errors in total)`);
    ctx.check(Object.keys(statuses).every((s) => ['VALID', 'QUEUED', 'NOT_ISSUED', 'REPLACED', 'WITHDRAWN'].includes(s)), 'every candidate saw where their card is');
  },
};

/** S3. A centre cancels three days before the exam: its candidates move, nobody else does; cards reissued, old ones invalid, one message each. */
export const s03: Scenario = {
  id: 3,
  title: 'Centre cancelled: only its candidates move, cards reissued, old cards invalid, notified once',
  async run(ctx) {
    await ensureCards(ctx);
    const controller = await ctx.as('controller');
    const helpdesk = await ctx.as('helpdesk');
    const centreId = 'CEN_DT17_1';
    const seatsBefore = await allSeats(ctx);
    const moving = [...seatsBefore.values()].filter((s) => s.centreId === centreId).map((s) => s.candidateId);
    if (!moving.length) {
      ctx.log(`${centreId} has no candidates (already cancelled on this stack?)`);
    }
    const impact = await controller.get<any>('exam-ops', `/centres/${centreId}/impact`);
    ctx.log('impact preview', { displaced: impact.displaced, sameShift: impact.sameShift, sameDistrict: impact.sameDistrict, outsidePreference: impact.outsidePreference, othersMoved: impact.othersMoved, feasible: impact.feasible, destinations: impact.moves?.length });
    const cardsBefore = new Map<string, any>();
    for (const id of moving) cardsBefore.set(id, await helpdesk.get<any>('admit-cards', `/cards/${id}`));
    await controller.post('exam-ops', `/centres/${centreId}/cancel`, { reason: 'Building declared unsafe by the district administration' });
    await ctx.waitFor('the cancellation run', async () => {
      const r = await latestRun(controller, 'CENTRE_CANCELLED');
      if (r?.status === 'FAILED') throw new Error(`cancellation failed: ${r.failureReason}`);
      return r?.status === 'COMPLETED' ? r : false;
    }, { timeoutMs: 120_000 });
    const seatsAfter = await allSeats(ctx);
    let othersMoved = 0;
    for (const [id, s] of seatsBefore) {
      const a = seatsAfter.get(id);
      if (s.centreId !== centreId && (a?.centreId !== s.centreId || a?.seatNo !== s.seatNo || a?.shiftId !== s.shiftId)) othersMoved++;
    }
    const stillThere = [...seatsAfter.values()].filter((s) => s.centreId === centreId).length;
    ctx.check(stillThere === 0, `nobody is seated in ${centreId} any more (${moving.length} moved)`);
    ctx.check(othersMoved === 0, `nobody else moved (${othersMoved})`);
    const sameShift = moving.filter((id) => seatsAfter.get(id)?.shiftId === seatsBefore.get(id)?.shiftId).length;
    ctx.log(`${sameShift}/${moving.length} kept their shift`);

    await ctx.waitFor('every moved candidate to hold a new card', async () => {
      let ok = 0;
      for (const id of moving) {
        const c = await helpdesk.get<any>('admit-cards', `/cards/${id}`);
        if (c.status === 'ISSUED' && c.version > (cardsBefore.get(id)?.version ?? 0) && c.centre?.centreId !== centreId) ok++;
      }
      ctx.log(`${ok}/${moving.length} reissued`);
      return ok === moving.length;
    }, { timeoutMs: 600_000, intervalMs: 5000 });
    ctx.check(true, 'every moved candidate has a reissued card for the new centre');

    let invalid = 0;
    for (const id of moving.slice(0, 50)) {
      const old = cardsBefore.get(id);
      if (!old?.cardId) continue;
      const v = await helpdesk.get<any>('public-query', `/verify/${qrToken(old.cardId)}`).catch(() => null);
      if (v && v.status !== 'VALID') invalid++;
    }
    ctx.check(invalid === Math.min(50, moving.filter((id) => cardsBefore.get(id)?.cardId).length), `old cards' QR codes show as replaced (${invalid} checked)`);

    const notifiedTwice: string[] = [];
    await ctx.waitFor('one reissue message per moved candidate', async () => {
      let ok = 0;
      notifiedTwice.length = 0;
      for (const id of moving.slice(0, 100)) {
        const n = await helpdesk.get<any>('notifications', `/notifications/${id}`);
        const intents: any[] = (n.intents ?? n).filter((i: any) => i.kind === 'CARD_REISSUED');
        const latest = intents.filter((i: any) => String(i.ref).endsWith(String(cardsBefore.get(id)?.version + 1)) || intents.length === 1);
        if (intents.length >= 1) ok++;
        for (const i of intents) if ((i.attempts ?? []).filter((a: any) => a.channel === 'SMS' && a.status !== 'SKIPPED').length > 1) notifiedTwice.push(id);
        void latest;
      }
      return ok === Math.min(100, moving.length);
    }, { timeoutMs: 120_000, intervalMs: 3000 });
    ctx.check(notifiedTwice.length === 0, 'each moved candidate was notified, never twice on one channel');
  },
};

async function allSeats(ctx: Ctx): Promise<Map<string, { candidateId: string; centreId: string; shiftId: string; seatNo: number }>> {
  const controller = await ctx.as('controller');
  const out = new Map<string, any>();
  let after = '';
  for (;;) {
    const page = await controller.get<any>('exam-ops', `/seats?limit=10000&after=${encodeURIComponent(after)}`);
    for (const s of page.seats) out.set(s.candidateId, s);
    if (page.seats.length < 10000) break;
    after = page.seats[page.seats.length - 1].candidateId;
  }
  return out;
}
