import { Router } from 'express';
import { z } from 'zod';
import { eventQueue, portOf, queues, serviceNames, type ServiceName } from '@ph/contracts';
import {
  clock, createApp, createLogger, faults, finishApp, getRedis, HttpError, intEnv, onShutdown, queue, readTrace,
  requireAuth, serviceUrl, setTraceService, startHttp, closeQueues,
} from '@ph/platform';

/**
 * Ops: the operator's (and the scenario runner's) controls. It owns no database and reads no
 * service's data: it moves the shared clock, flips fault switches, inspects queues and dead
 * letters in Redis, shows traces, and asks every service for its own invariant report.
 */
const SERVICE = 'ops';
setTraceService(SERVICE);
const logger = createLogger(SERVICE);
clock.start();

const allQueues = [...Object.values(queues), ...serviceNames.map((s) => eventQueue(s))];

const r = Router();
const staff = requireAuth('ops', 'controller');
const opsOnly = requireAuth('ops');

r.get('/clock', (_req, res) => {
  res.json({ now: clock.nowIso(), ...clock.state(), realNow: new Date().toISOString() });
});

const ClockBody = z.object({
  action: z.enum(['set', 'advance', 'freeze', 'unfreeze', 'reset']),
  iso: z.string().optional(),
  ms: z.number().int().optional(),
});
r.post('/clock', opsOnly, async (req, res) => {
  const b = ClockBody.parse(req.body);
  if (b.action === 'set') await clock.set(b.iso ?? new Date().toISOString());
  if (b.action === 'advance') await clock.advance(b.ms ?? 60_000);
  if (b.action === 'freeze') await clock.freeze();
  if (b.action === 'unfreeze') await clock.unfreeze();
  if (b.action === 'reset') await clock.reset();
  await clock.sync();
  res.json({ now: clock.nowIso(), ...clock.state() });
});

r.get('/queues', staff, async (_req, res) => {
  const rows = await Promise.all(
    allQueues.map(async (name) => {
      const q = queue(name);
      const counts = await q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'prioritized', 'paused');
      const workers = await q.getWorkersCount().catch(() => 0);
      return { name, ...counts, workers };
    }),
  );
  res.json({ queues: rows });
});

r.get('/dead-letters', staff, async (req, res) => {
  const names = typeof req.query.queue === 'string' ? [req.query.queue] : allQueues;
  const out = [];
  for (const name of names) {
    const failed = await queue(name).getFailed(0, 49);
    for (const j of failed) out.push({ queue: name, id: j.id, name: j.name, attemptsMade: j.attemptsMade, failedReason: j.failedReason, data: j.data, finishedOn: j.finishedOn });
  }
  res.json({ deadLetters: out });
});

r.post('/dead-letters/:queue/:id/retry', opsOnly, async (req, res) => {
  const job = await queue(String(req.params.queue)).getJob(String(req.params.id));
  if (!job) throw new HttpError(404, 'not_found', 'No such job');
  await job.retry('failed');
  res.json({ retried: job.id });
});

r.get('/faults', staff, async (_req, res) => {
  res.json({ faults: await faults.list() });
});
r.post('/faults/:component', opsOnly, async (req, res) => {
  const values = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).parse(req.body);
  await faults.set(String(req.params.component), values as any);
  res.json({ component: req.params.component, faults: await faults.get(String(req.params.component)) });
});
r.delete('/faults/:component', opsOnly, async (req, res) => {
  await faults.clear(String(req.params.component));
  res.json({ cleared: req.params.component });
});

r.get('/traces/:id', staff, async (req, res) => {
  res.json({ traceId: req.params.id, spans: await readTrace(String(req.params.id)) });
});

r.get('/alerts', staff, async (_req, res) => {
  const items = await getRedis().lrange('ph:alerts', 0, 199);
  res.json({ alerts: items.map((s) => JSON.parse(s)) });
});

/** Every service checks its own invariants on its own data; ops only gathers the answers. */
r.get('/invariants', async (_req, res) => {
  const reports = await Promise.all(
    serviceNames.map(async (s: ServiceName) => {
      try {
        const ctrl = AbortSignal.timeout(5000);
        const resp = await fetch(`${serviceUrl(s)}/internal/invariants`, { signal: ctrl });
        if (!resp.ok) return { service: s, ok: false, results: [{ id: `${s}.reachable`, name: 'Service answered', ok: false, detail: `HTTP ${resp.status}` }] };
        const body = (await resp.json()) as { ok: boolean; results: unknown[] };
        return { service: s, ...body };
      } catch (err) {
        return { service: s, ok: false, unreachable: true, results: [{ id: `${s}.reachable`, name: 'Service answered', ok: false, detail: (err as Error).message }] };
      }
    }),
  );
  res.json({ checkedAt: clock.nowIso(), ok: reports.every((r) => r.ok), services: reports });
});

const app = createApp(SERVICE, logger);
app.use(r);
finishApp(app, logger);
const server = await startHttp(app, intEnv('PORT', portOf.ops), logger);
onShutdown(async () => {
  server.close();
  await closeQueues();
}, logger);
