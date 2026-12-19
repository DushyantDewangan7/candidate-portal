import express from 'express';
import { clock, departmentSecret, faults, finishApp, verifyWebhook, type Logger } from '@ph/platform';

/**
 * A department's webhook receiver. Verifies `x-ph-signature` over the raw body with the
 * department's secret (401 if bad), answers 503 while `down` (or `down_<departmentId>`) is set,
 * and records every seq it accepts so a test or the runner can check order, gaps and duplicates.
 */
export function buildDepartmentSim(opts: { logger: Logger }) {
  const received = new Map<string, { seq: number; revisionNo: number; changes: number; voided: boolean; at: string }[]>();
  const stats = { accepted: 0, rejectedSignature: 0, rejectedDown: 0 };

  // Plain express (not createApp): the signature covers the exact bytes, so this route must read
  // the raw body before any JSON parser touches it.
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'department-sim' });
  });

  app.post('/hooks/:departmentId', express.text({ type: '*/*', limit: '5mb' }), async (req, res) => {
    const departmentId = String(req.params.departmentId);
    const f = await faults.get('department');
    if (f.down === true || f[`down_${departmentId}`] === true) {
      stats.rejectedDown++;
      res.status(503).json({ error: 'department_down' });
      return;
    }
    const raw = typeof req.body === 'string' ? req.body : '';
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    if (!verifyWebhook(departmentSecret(departmentId), raw, req.header('x-ph-signature'), 7 * 24 * 3600, nowSec)) {
      stats.rejectedSignature++;
      res.status(401).json({ error: 'bad_signature' });
      return;
    }
    const body = JSON.parse(raw) as { departmentId: string; seq: number; revisionNo: number; changes: unknown[]; voided?: boolean };
    if (body.departmentId !== departmentId) {
      stats.rejectedSignature++;
      res.status(401).json({ error: 'wrong_department' });
      return;
    }
    const list = received.get(departmentId) ?? [];
    list.push({ seq: body.seq, revisionNo: body.revisionNo, changes: body.changes.length, voided: !!body.voided, at: clock.nowIso() });
    received.set(departmentId, list);
    stats.accepted++;
    res.json({ ok: true, seq: body.seq });
  });

  app.use(express.json());

  const summary = (departmentId: string) => {
    const list = received.get(departmentId) ?? [];
    const arrival = list.map((r) => r.seq);
    const seen = new Set<number>();
    const duplicates: number[] = [];
    let outOfOrder = 0;
    let max = 0;
    for (const s of arrival) {
      if (seen.has(s)) duplicates.push(s);
      else if (s < max) outOfOrder++;
      seen.add(s);
      max = Math.max(max, s);
    }
    const seqs = [...seen].sort((a, b) => a - b);
    const gaps: number[] = [];
    for (let s = 1; s <= max; s++) if (!seen.has(s)) gaps.push(s);
    return { departmentId, seqs, arrival, gaps, duplicates, outOfOrder, deliveries: list };
  };

  app.get('/_received/:departmentId', (req, res) => {
    res.json(summary(String(req.params.departmentId)));
  });
  app.get('/_received', (_req, res) => {
    res.json({ stats, departments: [...received.keys()].sort().map((d) => { const s = summary(d); return { departmentId: d, count: s.seqs.length, gaps: s.gaps, duplicates: s.duplicates }; }) });
  });
  app.get('/_faults', async (_req, res) => {
    res.json(await faults.get('department'));
  });
  app.post('/_faults', async (req, res) => {
    await faults.set('department', req.body ?? {});
    res.json(await faults.get('department'));
  });
  app.post('/_reset', (_req, res) => {
    reset();
    res.json({ ok: true });
  });
  finishApp(app, opts.logger);

  function reset() {
    received.clear();
    stats.accepted = stats.rejectedSignature = stats.rejectedDown = 0;
  }

  return { app, stats, summary, reset };
}
