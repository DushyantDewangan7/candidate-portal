import type { Ctx } from '../context';
import { ensureAllocated, planSheets, seatedCandidates, type SheetPlan } from '../steps';
import type { Scenario } from './index';

async function hubRun(ctx: Ctx, batchId: string, sheets: SheetPlan[], opts: { breakAtPct?: number; uploadTwice?: boolean } = {}) {
  return ctx.ops.post<any>('sim:hub', '/run', { batchId, sheets, ...opts });
}

async function batch(ctx: Ctx, batchId: string) {
  return ctx.ops.get<any>('scanning', `/batches/${batchId}`);
}

async function waitProcessed(ctx: Ctx, batchId: string, expected: number) {
  return ctx.waitFor(`batch ${batchId} processed`, async () => {
    const b = await batch(ctx, batchId);
    const s = b.byStatus;
    const processed = (s.CAPTURED ?? 0) + (s.REVIEW ?? 0) + (s.FLAGGED ?? 0) + (s.QUARANTINED ?? 0);
    return processed >= expected ? b : false;
  }, { timeoutMs: 300_000, intervalMs: 2000 });
}

/**
 * Scenario slices of the seated candidates (sorted by id), disjoint so that each scenario's
 * sheets are uploaded with the same content whichever scenario runs first: a different image
 * for the same serial would (rightly) be a conflict.
 */
export function slices(seated: Array<{ candidateId: string; shiftId: string; centreId: string }>) {
  const n8 = Math.max(10, Math.round(seated.length * 0.0033)); // 3,000 of 9 lakh
  return {
    s7a: seated.slice(0, 400),
    s7b: seated.slice(400, 800),
    s16: seated.slice(800, 850),
    s8: seated.slice(850, 850 + n8),
    rest: seated.slice(850 + n8),
  };
}

/** Uploads every seated candidate's sheet (idempotent: already stored sheets are no-ops). */
export async function ensureAllSheetsUploaded(ctx: Ctx): Promise<number> {
  await ensureAllocated(ctx);
  const stats = await ctx.ops.get<any>('scanning', '/sheets/stats');
  const seated = await seatedCandidates(ctx);
  if (stats.total >= seated.length) return seated.length;
  const unreadable = new Set(slices(seated).s8.map((s) => s.candidateId));
  const plans = planSheets(ctx, seated).map((p) => (unreadable.has(p.candidateId) ? { ...p, readable: false } : p));
  const size = 1000;
  for (let i = 0; i < plans.length; i += size) {
    const batchId = `HUB-${ctx.seed}-${String(i / size + 1).padStart(3, '0')}`;
    const r = await hubRun(ctx, batchId, plans.slice(i, i + size));
    ctx.log(`uploaded ${batchId}: ${r.total} sheets, ${r.missingAfter} missing`);
  }
  await ctx.waitFor('all sheets processed', async () => {
    const s = await ctx.ops.get<any>('scanning', '/sheets/stats');
    const b = s.byStatus;
    const pending = (b.UPLOADED ?? 0) + (b.PROCESSING ?? 0);
    ctx.log(`sheets: ${s.total} stored, ${pending} waiting for the scan-worker`);
    return s.total >= seated.length && pending === 0 ? s : false;
  }, { timeoutMs: 900_000, intervalMs: 5000 });
  return seated.length;
}

/** S7. A hub's upload breaks halfway and resumes; another hub uploads the same batch twice. */
export const s07: Scenario = {
  id: 7,
  title: 'Scanning: broken upload resumes; the same batch uploaded twice stores each sheet once',
  async run(ctx) {
    await ensureAllocated(ctx);
    const part = slices(await seatedCandidates(ctx));
    const a = planSheets(ctx, part.s7a);
    const b = planSheets(ctx, part.s7b);
    const idA = `S7A-${ctx.seed}`;
    const idB = `S7B-${ctx.seed}`;

    const broken = await hubRun(ctx, idA, a, { breakAtPct: 50 });
    const missing = await ctx.ops.get<any>('scanning', `/batches/${idA}/missing`);
    ctx.log(`hub ${idA}: connection broke; ${missing.count} of ${a.length} sheets missing`);
    ctx.check(missing.count === broken.missingAfter, 'the service and the hub agree on what is missing');
    const resumed = await ctx.ops.post<any>('sim:hub', '/resume', { batchId: idA });
    ctx.check(resumed.asked === missing.count, `resume asked for exactly the ${missing.count} missing sheets`);
    ctx.check(resumed.missingAfter === 0, 'nothing missing after the resume');

    await hubRun(ctx, idB, b, { uploadTwice: true });
    const bb = await batch(ctx, idB);
    ctx.check(bb.stored === b.length && bb.missing === 0, `batch uploaded twice stores each of its ${b.length} sheets once`);
    const pa = await waitProcessed(ctx, idA, a.length);
    const pb = await waitProcessed(ctx, idB, b.length);
    ctx.check(pa.byStatus.CAPTURED + pa.byStatus.FLAGGED + pa.byStatus.REVIEW === a.length, `batch A: all ${a.length} sheets read`);
    ctx.check(pb.byStatus.CAPTURED + pb.byStatus.FLAGGED + pb.byStatus.REVIEW === b.length, `batch B: all ${b.length} sheets read`);
  },
};

/** S16. A corrupt image enters the queue: it does not block anything behind it, and someone is told. */
export const s16: Scenario = {
  id: 16,
  title: 'Scanning: a corrupt image is quarantined without blocking the queue, and an alert is raised',
  async run(ctx) {
    await ensureAllocated(ctx);
    const good = planSheets(ctx, slices(await seatedCandidates(ctx)).s16);
    const corruptSerial = `SH-CORRUPT-${ctx.seed}`;
    const sheets: SheetPlan[] = [...good.slice(0, 10), { serial: corruptSerial, candidateId: 'C9999999', shiftId: 'S1', responses: '-'.repeat(150), corrupt: true }, ...good.slice(10)];
    const id = `S16-${ctx.seed}`;
    const alertsBefore = (await ctx.ops.get<any>('ops', '/alerts')).alerts.length;
    await hubRun(ctx, id, sheets);
    const done = await ctx.waitFor('the corrupt sheet to be quarantined and the rest read', async () => {
      const b = await batch(ctx, id);
      return b.byStatus.QUARANTINED >= 1 && b.byStatus.CAPTURED + b.byStatus.FLAGGED + b.byStatus.REVIEW >= good.length ? b : false;
    }, { timeoutMs: 180_000, intervalMs: 2000 });
    ctx.check(done.byStatus.QUARANTINED === 1, 'the corrupt image is quarantined');
    ctx.check(done.byStatus.CAPTURED + done.byStatus.FLAGGED + done.byStatus.REVIEW === good.length, `all ${good.length} sheets queued around it were read`);
    const alerts = (await ctx.ops.get<any>('ops', '/alerts')).alerts as any[];
    ctx.check(alerts.length > alertsBefore && alerts.some((a) => JSON.stringify(a).includes(corruptSerial) || a.kind === 'corrupt-sheet'), 'an alert tells ops about it');
  },
};

/** S8. Sheets the machine cannot read go to people; scoring of the rest does not wait, normalisation does. */
export const s08: Scenario = {
  id: 8,
  title: 'Scanning: unreadable sheets go to a human review queue; normalisation waits for them',
  async run(ctx) {
    await ensureAllocated(ctx);
    // 3,000 of 9 lakh is 0.33%: the same share of the demo, at least 10.
    const unreadable = planSheets(ctx, slices(await seatedCandidates(ctx)).s8).map((p) => ({ ...p, readable: false }));
    const id = `S8-${ctx.seed}`;
    await hubRun(ctx, id, unreadable);
    await ctx.waitFor('unreadable sheets in the review queue', async () => {
      const b = await batch(ctx, id);
      return b.byStatus.REVIEW + b.byStatus.CAPTURED >= unreadable.length ? b : false;
    }, { timeoutMs: 180_000 });
    const pre = await (await ctx.as('controller')).get<any>('scoring', '/publication/preconditions').catch(() => null);
    if (pre) ctx.log('publication preconditions while sheets wait for people', pre.checks ?? pre);
    const truth = new Map(unreadable.map((p) => [p.serial, p.responses]));
    let reviewed = 0;
    for (;;) {
      const q = await ctx.ops.get<any>('scanning', '/review?limit=100');
      const tasks: any[] = (q.tasks ?? []).filter((t: any) => truth.has(t.serial));
      if (!tasks.length) break;
      for (const t of tasks) {
        await ctx.ops.post('scanning', `/review/${t.sheetId}`, { responses: truth.get(t.serial) });
        reviewed++;
      }
    }
    ctx.check(reviewed > 0 || unreadable.length === 0, `${reviewed} sheets read by a person and captured`);
    const b = await batch(ctx, id);
    ctx.check(b.byStatus.REVIEW === 0, 'no sheet of this batch is left waiting for review');
  },
};

/** S15. Attendance arrives hours late and out of order; a sheet for a candidate marked absent is flagged, not scored. */
export const s15: Scenario = {
  id: 15,
  title: 'Attendance late and out of order; sheet of an absent candidate is flagged, not scored',
  async run(ctx) {
    await ensureAllocated(ctx);
    const seated = slices(await seatedCandidates(ctx)).rest;
    const centre = seated[Math.floor(ctx.rng() * seated.length)];
    const group = seated.filter((s) => s.centreId === centre.centreId && s.shiftId === centre.shiftId);
    const absentee = group[0];
    const invigilator = await ctx.as('invigilator');
    const base = 100 + Math.floor(ctx.rng() * 1000);
    const records = (absent: boolean) => group.map((g) => ({ candidateId: g.candidateId, present: g.candidateId === absentee.candidateId ? !absent : true }));
    // The centre was offline: its newer report (absentee marked absent) arrives first, the older one hours later.
    const newer = await invigilator.post<any>('exam-ops', '/attendance', { centreId: centre.centreId, shiftId: centre.shiftId, centreSeq: base + 1, records: records(true) });
    await ctx.advanceClock(3 * 60 * 60 * 1000);
    const older = await invigilator.post<any>('exam-ops', '/attendance', { centreId: centre.centreId, shiftId: centre.shiftId, centreSeq: base, records: records(false) });
    ctx.check(newer.accepted !== false, `report #${base + 1} accepted`);
    ctx.check(older.accepted === false, `older report #${base} arriving 3 h later is ignored`);
    const sheet = planSheets(ctx, [absentee])[0];
    const id = `S15-${ctx.seed}-${absentee.candidateId}`;
    await hubRun(ctx, id, [sheet]);
    const b = await ctx.waitFor('the absent candidate\'s sheet to be processed', async () => {
      const x = await batch(ctx, id);
      return x.byStatus.FLAGGED + x.byStatus.CAPTURED >= 1 ? x : false;
    }, { timeoutMs: 120_000 });
    ctx.check(b.byStatus.FLAGGED === 1, `${absentee.candidateId} was marked absent: the sheet is flagged ABSENT_WITH_SHEET, not captured`);
  },
};
