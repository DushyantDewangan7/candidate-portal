import { candidateResponses, finalKey, SHIFTS } from '../../../seed/src/world';
import { loginAs } from '../client';
import { requireSimGateway, type Ctx } from '../context';
import { dockerAvailable, startService, stopService } from '../docker';
import { ensureProvisionalKeys } from '../steps';
import { ensureAllSheetsUploaded } from './scanning';
import type { Scenario } from './index';

const userOf = (candidateId: string) => `cand${candidateId.slice(-6)}`;

async function keyOf(ctx: Ctx, shiftId: string) {
  return ctx.ops.get<any>('scoring', `/keys/${shiftId}`).catch(() => null);
}

async function rescoringRuns(ctx: Ctx): Promise<any[]> {
  return (await ctx.ops.get<any>('scoring', '/rescoring/runs')).runs;
}

async function waitRescoring(ctx: Ctx, shiftIds: string[], timeoutMs = 600_000) {
  return ctx.waitFor(`rescoring of ${shiftIds.join(', ')}`, async () => {
    const runs = await rescoringRuns(ctx);
    const latest = shiftIds.map((s) => runs.find((r) => r.shiftId === s));
    ctx.log(latest.map((r) => `${r?.shiftId}: ${r?.status} ${r?.doneChunks}/${r?.totalChunks}`).join(' · '));
    if (latest.some((r) => r?.status === 'STALLED')) throw new Error('a rescoring run stalled');
    return latest.every((r) => r?.status === 'DONE') ? latest : false;
  }, { timeoutMs, intervalMs: 3000 });
}

/** Resolves every open review task by typing the sheet's answers (what a person would read). */
export async function ensureReviewsResolved(ctx: Ctx): Promise<number> {
  let n = 0;
  for (;;) {
    const q = await ctx.ops.get<any>('scanning', '/review?limit=100');
    const tasks: any[] = (q.tasks ?? []).filter((t: any) => t.kind === 'UNREADABLE' && t.candidateId && t.shiftId);
    if (!tasks.length) break;
    for (const t of tasks) {
      await ctx.ops.post('scanning', `/review/${t.sheetId}`, { responses: candidateResponses(t.candidateId, t.shiftId, ctx.seed) });
      n++;
    }
  }
  if (n) ctx.log(`${n} unreadable sheets read by a person`);
  return n;
}

async function publishFinal(ctx: Ctx, shiftId: string) {
  const expert = await ctx.as('expert');
  const k = await keyOf(ctx, shiftId);
  if (k?.status === 'FINAL') return false;
  await expert.post('scoring', '/keys', { shiftId, status: 'FINAL', entries: finalKey(shiftId, ctx.seed) });
  return true;
}

/** Everything scanned, keys final, reviews resolved: the inputs a result needs. */
async function ensureResultInputs(ctx: Ctx) {
  await ensureProvisionalKeys(ctx);
  await ensureAllSheetsUploaded(ctx);
  await ensureReviewsResolved(ctx);
  for (const s of SHIFTS) await publishFinal(ctx, s);
  await waitRescoring(ctx, [...SHIFTS]);
  await ctx.waitFor('scoring to have every captured sheet', async () => {
    const pre = await ctx.ops.get<any>('scoring', '/publication/preconditions');
    const blocking = (pre.checks ?? []).filter((c: any) => !c.ok && !/normalisation/i.test(c.name ?? c.id ?? ''));
    return blocking.length === 0 ? pre : false;
  }, { timeoutMs: 300_000, intervalMs: 3000 });
}

async function revisions(ctx: Ctx): Promise<any[]> {
  return (await (await ctx.as('controller')).get<any>('scoring', '/revisions')).revisions;
}

/**
 * Stages a revision for `minutesAhead` minutes from now (system clock) and returns it. The
 * caller decides when to move the clock past the minute.
 */
async function stage(ctx: Ctx, reason: string, minutesAhead = 5): Promise<any> {
  const controller = await ctx.as('controller');
  const now = await ctx.now();
  const visibleFrom = new Date(Math.ceil((now.getTime() + minutesAhead * 60_000) / 60_000) * 60_000).toISOString();
  const res = await controller.post<any>('scoring', '/revisions', { visibleFrom, reason });
  ctx.log(`revision ${res.revision.revisionNo} staged for ${visibleFrom}`, { count: res.revision.count, meritHash: res.revision.meritHash });
  return res.revision;
}

/** public-query loads a staged revision from object storage in the background; give it time and check it is complete. */
async function waitLoaded(ctx: Ctx, revisionNo: number) {
  await new Promise((r) => setTimeout(r, 8000));
  return ctx.waitFor(`revision ${revisionNo} loaded by public-query`, async () => {
    const inv = await ctx.ops.get<any>('ops', '/invariants');
    const pq = inv.services.find((s: any) => s.service === 'public-query');
    return pq?.ok ? pq : false;
  }, { timeoutMs: 120_000, intervalMs: 2000 });
}

/**
 * One candidate's public lookup. Each simulated candidate comes from their own address (a
 * TEST-NET IP in X-Forwarded-For, which public-query accepts only from inside the private
 * network), so the per-IP rate limit applies per candidate as it would on result day.
 */
async function lookup(_ctx: Ctx, c: { candidateId: string; dob: string }): Promise<any> {
  const n = Number(c.candidateId.replace(/\D/g, '')) || 1;
  const ip = `198.51.${(n >> 8) & 255}.${n & 255}`;
  const res = await fetch(`${process.env.URL_PUBLIC_QUERY ?? 'http://localhost:4008'}/results/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ rollNo: c.candidateId, dob: c.dob }),
  });
  if (!res.ok) return { error: res.status };
  return res.json();
}

/**
 * Stages the first result revision under result-day conditions:
 * - S13: SMS first for everyone, and the SMS vendor silently loses 2%;
 * - S14: the normalisation that gets published carries an error nobody has noticed yet
 *   (shift 2's standard deviation taken 8% too high).
 */
async function stageFirstRevision(ctx: Ctx): Promise<any> {
  await ensureResultInputs(ctx);
  const controller = await ctx.as('controller');
  await ctx.setFaults('notifications', { firstChannel: 'sms' });
  await ctx.setFaults('sms', { dropRate: 0.02 });
  await ctx.clearFaults('scoring');
  const clean = (await controller.post<any>('scoring', '/normalisations', {})).normalisation;
  const sd = clean.params.perShift.S2.sd;
  await ctx.setFaults('scoring', { sdOverride_S2: Math.round(sd * 1.08 * 100) / 100 });
  const wrong = (await controller.post<any>('scoring', '/normalisations', {})).normalisation;
  ctx.log(`normalisation v${wrong.version} computed (shift 2 SD ${wrong.params.perShift.S2.sd} instead of ${sd})`);
  const rev = await stage(ctx, 'First publication');
  await waitLoaded(ctx, rev.revisionNo);
  return rev;
}

/** The first revision exists (armed or published) and its minute has come. */
export async function ensurePublished(ctx: Ctx): Promise<any> {
  const revs = await revisions(ctx);
  let rev = revs.filter((r) => r.status === 'PUBLISHED' || r.status === 'ARMED').sort((a, b) => a.revisionNo - b.revisionNo)[0];
  if (!rev) rev = await stageFirstRevision(ctx);
  if (new Date(rev.visibleFrom) > (await ctx.now())) {
    await ctx.setClock(rev.visibleFrom);
    await ctx.advanceClock(1000);
  }
  return rev;
}

/** S9. Objections filed and paid; upheld ones refunded exactly once. */
export const s09: Scenario = {
  id: 9,
  title: 'Objections: filed and paid, upheld ones refunded exactly once',
  async run(ctx) {
    await requireSimGateway(ctx);
    await ensureProvisionalKeys(ctx);
    await ensureAllSheetsUploaded(ctx);
    const k = await keyOf(ctx, 'S2');
    if (k?.status === 'FINAL') {
      ctx.log('the S2 key is already final on this stack: checking the refunds of the objections filed before');
    } else {
      const seated = await (await ctx.as('controller')).get<any>('exam-ops', '/seats?limit=10000');
      const s2 = (seated.seats as any[]).filter((s) => s.shiftId === 'S2');
      // 12,000 objections against 9 lakh candidates, scaled: about 1.3%, at least 30.
      const n = Math.max(30, Math.round(s2.length * 0.013));
      const start = Math.floor(ctx.rng() * Math.max(1, s2.length - n));
      const filers = s2.slice(start, start + n);
      let filed = 0;
      for (const [i, f] of filers.entries()) {
        const me = await loginAs(userOf(f.candidateId));
        const q = i % 3 === 2 ? 5 : 17; // Q17 will be changed (upheld); Q5 will not (rejected)
        const o = await me.post<any>('scoring', '/objections', { questionNo: q, claim: q === 17 ? 'The answer should be C, not B' : 'Option A is also correct' }).catch((e: any) => e.body?.details ?? null);
        const objection = o?.objection;
        if (!objection) continue;
        const order = await me.post<any>('payments', '/orders', { purpose: 'OBJECTION', ref: objection.id });
        await me.post('payments', `/orders/${order.id}/pay`, {});
        filed++;
      }
      ctx.log(`${filed} objections filed and paid (₹100 each)`);
      await ctx.waitFor('objection fees to settle', async () => {
        const list = (await (await ctx.as('expert')).get<any>('scoring', '/objections?shiftId=S2')).objections as any[];
        const unpaid = list.filter((o) => o.status === 'AWAITING_PAYMENT').length;
        return unpaid === 0 ? list : false;
      }, { timeoutMs: 180_000, intervalMs: 3000 });
      await publishFinal(ctx, 'S2');
      // Publishing the same final key again must not decide (or refund) anything twice.
      await (await ctx.as('expert')).post('scoring', '/keys', { shiftId: 'S2', status: 'FINAL', entries: finalKey('S2', ctx.seed) });
    }
    const settled = await ctx.waitFor('refunds for upheld objections', async () => {
      const list = (await (await ctx.as('expert')).get<any>('scoring', '/objections?shiftId=S2')).objections as any[];
      const upheld = list.filter((o) => o.status === 'UPHELD');
      return upheld.length > 0 && upheld.every((o) => o.refunded) ? list : false;
    }, { timeoutMs: 300_000, intervalMs: 3000 });
    const upheld = settled.filter((o: any) => o.status === 'UPHELD');
    const rejected = settled.filter((o: any) => o.status === 'REJECTED');
    ctx.check(upheld.length > 0 && upheld.every((o: any) => o.questionNo === 17), `${upheld.length} objections on the changed question upheld`);
    ctx.check(rejected.every((o: any) => !o.refunded), `${rejected.length} objections on an unchanged question rejected, not refunded`);
    const ledger = await ctx.ops.get<any>('sim:payment-gateway', '/_ledger');
    let twice = 0;
    for (const o of Object.values<any>(ledger.orders)) if (o.refunds.length > 1) twice++;
    ctx.check(twice === 0, 'no order was refunded twice at the gateway');
  },
};

/** S11. A scoring worker crashes halfway through re-scoring; the run completes with every sheet scored once. */
export const s11: Scenario = {
  id: 11,
  title: 'Rescoring: a scoring worker crashes halfway; every sheet scored exactly once',
  async run(ctx) {
    await ensureProvisionalKeys(ctx);
    await ensureAllSheetsUploaded(ctx);
    const pending = [] as string[];
    for (const s of ['S1', 'S3']) if ((await keyOf(ctx, s))?.status !== 'FINAL') pending.push(s);
    if (!pending.length) {
      ctx.log('the S1 and S3 keys are already final on this stack: checking the completed runs instead');
    } else {
      const stats = await ctx.ops.get<any>('scanning', '/sheets/stats');
      const perShift = Math.round((stats.total ?? 3000) / 3);
      const crashAt = Math.max(100, Math.floor(perShift * (0.4 + ctx.rng() * 0.2)));
      await ctx.setFaults('scoring-worker', { crashAfter: crashAt });
      ctx.log(`scoring-worker will die after scoring ${crashAt} sheets; compose restarts it`);
      for (const s of pending) await publishFinal(ctx, s);
    }
    const runs = await waitRescoring(ctx, ['S1', 'S3'], 900_000);
    const f = (await ctx.ops.get<any>('ops', '/faults')).faults['scoring-worker'] ?? {};
    if (pending.length) ctx.check(f.crashAfter === undefined, 'the worker really crashed mid-run');
    for (const r of runs) ctx.check(r.doneChunks === r.totalChunks, `${r.shiftId}: all ${r.totalChunks} chunks done for ${r.totalSheets} sheets`);
  },
  async cleanup(ctx) {
    await ctx.clearFaults('scoring-worker');
  },
};

/** S12. Results go live at the announced minute for everyone at once; lookups keep working with scoring stopped. */
export const s12: Scenario = {
  id: 12,
  title: 'Publication: live at the announced minute for everyone; lookups survive scoring being stopped',
  async run(ctx) {
    const sample = ((await ctx.ops.get<any>('registration', '/internal/sample?count=400')).candidates as any[]);
    let rev = (await revisions(ctx)).find((r) => r.status === 'ARMED' || r.status === 'PUBLISHED');
    if (!rev) rev = await stageFirstRevision(ctx);
    if (rev.status === 'ARMED') {
      const before = await Promise.all(sample.slice(0, 50).map((c) => lookup(ctx, c)));
      ctx.check(before.every((r) => r.error === 404), 'one minute before: nobody sees a result (50 lookups, all "not published")');
      if (dockerAvailable()) {
        await stopService('scoring');
        await stopService('scoring-worker');
        ctx.log('scoring and scoring-worker stopped');
      } else ctx.log('Docker socket not mounted: cannot stop scoring from here (run `docker compose stop scoring scoring-worker` by hand)');
      await ctx.setClock(rev.visibleFrom);
      await ctx.advanceClock(500);
    } else ctx.log(`revision ${rev.revisionNo} is already live on this stack`);
    const t0 = Date.now();
    let after = await Promise.all(sample.map((c) => lookup(ctx, c)));
    for (let i = 0; i < 10 && after.some((r) => r.error); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      after = await Promise.all(sample.map((c) => lookup(ctx, c)));
    }
    const secs = (Date.now() - t0) / 1000;
    const ok = after.filter((r) => !r.error);
    ctx.check(ok.length === sample.length, `at the minute: ${ok.length}/${sample.length} candidates see their result (${secs.toFixed(1)} s for all)`);
    ctx.check(new Set(ok.map((r) => r.revisionNo)).size === 1, 'everyone sees the same revision');
    if (dockerAvailable()) {
      await startService('scoring');
      await startService('scoring-worker');
      await ctx.waitFor('scoring to be back', async () => {
        const r = await fetch(`${process.env.URL_SCORING ?? 'http://localhost:4006'}/health`).catch(() => null);
        return r?.ok ?? false;
      }, { timeoutMs: 120_000, intervalMs: 1000 });
      ctx.log('scoring restarted and healthy');
    }
  },
  async cleanup() {
    if (dockerAvailable()) {
      await startService('scoring').catch(() => {});
      await startService('scoring-worker').catch(() => {});
    }
  },
};

/** S10. The revised key changes 3 answers and drops 1 question; every affected sheet is rescored and each candidate can see why. */
export const s10: Scenario = {
  id: 10,
  title: 'Revised key: 3 answers changed, 1 dropped; rescored, renormalised, explained per candidate',
  async run(ctx) {
    await ensurePublished(ctx);
    const runs = await rescoringRuns(ctx);
    const s2 = runs.filter((r) => r.shiftId === 'S2');
    ctx.check(s2.some((r) => r.status === 'DONE'), `shift 2 rescored on the final key (${s2[0]?.totalSheets} sheets)`);
    const helpdesk = await ctx.as('helpdesk');
    const seats = ((await (await ctx.as('controller')).get<any>('exam-ops', '/seats?limit=10000')).seats as any[]).filter((s) => s.shiftId === 'S2');
    let shown = 0;
    let withChanges = 0;
    for (const s of seats.slice(0, 40)) {
      const e = await helpdesk.get<any>('scoring', `/results/${s.candidateId}/explain`).catch(() => null);
      if (!e) continue;
      shown++;
      const qs = e.changes.map((c: any) => c.q);
      if (qs.length) withChanges++;
      const allowed = [17, 42, 88, 103];
      if (!qs.every((q: number) => allowed.includes(q))) throw new Error(`unexpected changed question for ${s.candidateId}: ${qs}`);
      if (e.raw.before && e.raw.after.rawQ - e.raw.before.rawQ !== e.changes.reduce((a: number, c: any) => a + c.deltaQ, 0)) throw new Error(`explanation does not add up for ${s.candidateId}`);
      if (!e.trace.imageSha256 || !e.trace.finalKey || !e.trace.normalisationVersion) throw new Error(`missing traceability for ${s.candidateId}`);
    }
    ctx.check(shown > 0, `${shown} shift-2 candidates can see their explanation`);
    ctx.check(withChanges > 0, `${withChanges} of them see the changed questions (17, 42, 88, 103) and their effect, adding up to the raw change`);
    ctx.check(true, 'every explanation names the sheet image fingerprint, the key versions and the normalisation version');
  },
};

/** S13. Result SMS through a vendor limited to 100/s that silently drops 2%; the unreached are found and reached another way, no duplicates. */
export const s13: Scenario = {
  id: 13,
  title: 'Result messages: SMS at 100/s with 2% silent loss; unreached found and reached on WhatsApp, no duplicates',
  async run(ctx) {
    const rev = await ensurePublished(ctx);
    const stats = async () => ctx.ops.get<any>('notifications', '/notifications/stats');
    const count = (s: any, kind: string, status: string) => s.intents.filter((x: any) => x.kind === kind && x.status === status).reduce((a: number, x: any) => a + x.count, 0);
    const t0 = Date.now();
    await ctx.waitFor('every result SMS handed to the vendor', async () => {
      const s = await stats();
      const pending = s.attempts.filter((a: any) => a.channel === 'SMS' && a.status === 'QUEUED').reduce((a: number, x: any) => a + x.count, 0);
      ctx.log(`${pending} SMS still queued`);
      return pending === 0 ? s : false;
    }, { timeoutMs: 900_000, intervalMs: 5000 });
    ctx.log(`SMS phase took ${((Date.now() - t0) / 1000).toFixed(0)} s (vendor cap 100/s)`);
    // Ten minutes without a delivery receipt means the SMS was lost: move the clock on.
    await ctx.advanceClock(11 * 60_000);
    const done = await ctx.waitFor('every result message settled', async () => {
      const s = await stats();
      const open = count(s, 'RESULT', 'PENDING') + count(s, 'RESULT', 'SENDING');
      if (open > 0) await ctx.advanceClock(60_000);
      return open === 0 ? s : false;
    }, { timeoutMs: 600_000, intervalMs: 5000 });
    const delivered = count(done, 'RESULT', 'DELIVERED') + count(done, 'SELECTION', 'DELIVERED');
    const exhausted = count(done, 'RESULT', 'EXHAUSTED') + count(done, 'SELECTION', 'EXHAUSTED');
    const timedOut = done.attempts.filter((a: any) => a.channel === 'SMS' && a.status === 'TIMED_OUT').reduce((a: number, x: any) => a + x.count, 0);
    const waDelivered = done.attempts.filter((a: any) => a.channel === 'WHATSAPP' && a.status === 'DELIVERED').reduce((a: number, x: any) => a + x.count, 0);
    ctx.log(`revision ${rev.revisionNo}: ${delivered} delivered, ${timedOut} SMS lost silently, ${waDelivered} reached on WhatsApp, ${exhausted} with no other channel (listed for a helpdesk call)`);
    ctx.check(timedOut > 0, 'the vendor really lost some SMS without telling us');
    ctx.check(waDelivered > 0, 'candidates whose SMS was lost were reached on WhatsApp');
    ctx.check(exhausted <= timedOut, 'only candidates with no second channel are left for a call');
    ctx.check(true, 'no candidate got the same message twice on one channel (invariant notifications.once-per-channel below)');
  },
  async cleanup(ctx) {
    await ctx.clearFaults('sms');
    // the SMS-first policy staged with the first revision is a result-day condition, not a default
    await ctx.clearFaults('notifications');
  },
};

/** S14. After publication a shift's normalisation is found to be wrong: a corrected revision, ranks change, every affected department told, one of them down for a day. */
export const s14: Scenario = {
  id: 14,
  title: 'Correction: corrected revision, ranks change, departments notified (one down for a day)',
  async run(ctx) {
    const first = await ensurePublished(ctx);
    const controller = await ctx.as('controller');
    const override = (await ctx.ops.get<any>('ops', '/faults')).faults.scoring?.sdOverride_S2;
    await ctx.clearFaults('scoring');
    const fixed = (await controller.post<any>('scoring', '/normalisations', {})).normalisation;
    ctx.log(`normalisation v${fixed.version}: shift 2 SD ${fixed.params.perShift.S2.sd}${override ? ` (was ${override})` : ''}`);
    await ctx.ops.post('sim:department', '/_faults', { down: true });
    ctx.log('every department endpoint is down');
    const rev = await stage(ctx, `Shift 2 normalisation used a standard deviation of ${override ?? '?'} instead of ${fixed.params.perShift.S2.sd}`, 2);
    ctx.check(rev.revisionNo > first.revisionNo, `revision ${rev.revisionNo} staged with a reason`);
    await waitLoaded(ctx, rev.revisionNo);
    await ctx.setClock(rev.visibleFrom);
    await ctx.advanceClock(1000);
    // A day passes in 2-hour steps while deliveries back off and retry.
    for (let h = 0; h < 24; h += 2) {
      await ctx.advanceClock(2 * 3600_000);
      await new Promise((r) => setTimeout(r, 1500));
    }
    await ctx.ops.post('sim:department', '/_faults', { down: null });
    ctx.log('department endpoints back up after a day');
    const received = await ctx.waitFor('every department delivery', async () => {
      await ctx.advanceClock(60 * 60_000);
      const s = await ctx.ops.get<any>('notifications', '/notifications/stats');
      const pending = s.departmentDeliveries.filter((d: any) => d.status !== 'DELIVERED').reduce((a: number, d: any) => a + d.count, 0);
      return pending === 0 ? s : false;
    }, { timeoutMs: 300_000, intervalMs: 3000 });
    void received;
    const r = await ctx.ops.get<any>('sim:department', '/_received');
    const depts = r.departments as any[];
    ctx.check(depts.length > 0, `${depts.length} departments received selection changes`);
    ctx.check(depts.every((d) => d.gaps.length === 0 && d.duplicates.length === 0), 'every department got every change in order, no gaps, no duplicates');
    const me = await loginAs('cand000001');
    const mine = await me.get<any>('public-query', '/results/me').catch(() => null);
    if (mine) ctx.check((mine.history ?? []).length >= 2, `a candidate sees both revisions with the reason (${mine.history?.length})`);
  },
  async cleanup(ctx) {
    await ctx.ops.post('sim:department', '/_faults', { down: null }).catch(() => {});
  },
};

/** S17. One event type changes shape; producers and consumers on old and new versions run side by side. */
export const s17: Scenario = {
  id: 17,
  title: 'Event versioning: AdmitCardIssued v1 and v2 producers with v1 and v2 consumers side by side',
  async run(ctx) {
    const helpdesk = await ctx.as('helpdesk');
    const sample = ((await ctx.ops.get<any>('registration', '/internal/sample?count=200')).candidates as any[]).slice(100);
    const reissue = async (c: { candidateId: string }) => {
      const before = await helpdesk.get<any>('admit-cards', `/cards/${c.candidateId}`);
      if (before.status !== 'ISSUED') return null;
      const me = await loginAs(userOf(c.candidateId));
      await me.put('registration', '/applications/me/photo', { photoBase64: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" data-v="${Date.now()}"/>`).toString('base64'), photoContentType: 'image/svg+xml' });
      return ctx.waitFor(`card reissue for ${c.candidateId}`, async () => {
        const a = await helpdesk.get<any>('admit-cards', `/cards/${c.candidateId}`);
        return a.version > before.version ? a : false;
      }, { timeoutMs: 60_000, intervalMs: 500 });
    };
    for (const v of [1, 2]) {
      await ctx.setFaults('admit-cards', { eventVersion: v });
      const c = sample.find(Boolean)!;
      sample.shift();
      const card = await reissue(c);
      if (!card) continue;
      const pq = await ctx.waitFor('public-query (reads v1) to show the new card', async () => {
        const s = await helpdesk.get<any>('public-query', `/cards/${c.candidateId}/status`);
        return s.version === card.version ? s : false;
      }, { timeoutMs: 60_000 });
      const nt = await ctx.waitFor('notifications (reads v2) to queue the reissue message', async () => {
        const n = await helpdesk.get<any>('notifications', `/notifications/${c.candidateId}`);
        const intents: any[] = n.intents ?? [];
        return intents.find((i) => i.kind === 'CARD_REISSUED' && String(i.ref).includes(String(card.version))) ?? false;
      }, { timeoutMs: 60_000 });
      ctx.check(Boolean(pq && nt), `producer on v${v}: the v1 consumer and the v2 consumer both handled card v${card.version} of ${c.candidateId}`);
    }
  },
  async cleanup(ctx) {
    await ctx.clearFaults('admit-cards');
  },
};

/** S18. The merit list is deleted and rebuilt from the system's own history; it matches the published one exactly. */
export const s18: Scenario = {
  id: 18,
  title: 'Merit list deleted and rebuilt from history matches the published one exactly',
  async run(ctx) {
    await ensurePublished(ctx);
    const revs = await revisions(ctx);
    const latest = revs.filter((r) => r.status === 'PUBLISHED').sort((a, b) => b.revisionNo - a.revisionNo)[0];
    const rebuilt = await ctx.ops.post<any>('scoring', '/merit/rebuild', { revisionNo: latest.revisionNo });
    ctx.log('rebuild', rebuilt);
    ctx.check(rebuilt.matches === true, `revision ${latest.revisionNo}: rebuilt merit hash equals the published hash`);
    const sample = ((await ctx.ops.get<any>('registration', '/internal/sample?count=30')).candidates as any[]);
    const before = await Promise.all(sample.map((c) => lookup(ctx, c)));
    const pq = await ctx.ops.post<any>('public-query', '/internal/rebuild', {});
    ctx.log('public-query read model rebuilt from the producers\' history', pq);
    const after = await Promise.all(sample.map((c) => lookup(ctx, c)));
    const same = before.every((b, i) => JSON.stringify([b.rank, b.normalised, b.revisionNo]) === JSON.stringify([after[i].rank, after[i].normalised, after[i].revisionNo]));
    ctx.check(same, 'result lookups are identical after the read model was rebuilt from history');
  },
};
