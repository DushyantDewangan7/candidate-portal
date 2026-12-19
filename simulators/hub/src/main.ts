import { z } from 'zod';
import { simulatorPorts } from '@ph/contracts';
import { createApp, createLogger, env, faults, finishApp, HttpError, intEnv, setTraceService, startHttp, onShutdown, closeRedis } from '@ph/platform';
import { resumeBatch, runBatch, UnknownBatchError, type HubConfig } from './hub';
import { RESPONSES_RE, SERIAL_RE } from './sheet';

/**
 * Scanning hub simulator (port 4105). Fault switches (component `hub`, also settable from ops):
 * breakAtPct, uploadTwice, unreadableRate, corruptCount. Values in a /run body win over switches.
 */
const COMPONENT = 'hub';
setTraceService('hub-sim');
const logger = createLogger('hub-sim');
const SCANNING_URL = env('SCANNING_URL', 'http://localhost:4005');
const REGISTRATION_URL = env('REGISTRATION_URL', 'http://localhost:4001');

const SheetSpec = z.object({
  serial: z.string().regex(SERIAL_RE),
  candidateId: z.string().min(1),
  shiftId: z.string().min(1),
  responses: z.string().regex(RESPONSES_RE),
  readable: z.boolean().optional(),
  corrupt: z.boolean().optional(),
});
const RunBody = z.object({
  batchId: z.string().regex(SERIAL_RE),
  hubToken: z.string().optional(),
  sheets: z.array(SheetSpec).min(1).max(20_000),
  breakAtPct: z.number().min(0).max(100).optional(),
  uploadTwice: z.boolean().optional(),
  unreadableRate: z.number().min(0).max(1).optional(),
  corruptCount: z.number().int().min(0).optional(),
});
const ResumeBody = z.object({ batchId: z.string().regex(SERIAL_RE), hubToken: z.string().optional() });

async function login(): Promise<string> {
  const res = await fetch(`${REGISTRATION_URL}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: env('HUB_USERNAME', 'hub-01'), password: env('HUB_PASSWORD', 'demo123') }),
  });
  if (!res.ok) throw new HttpError(502, 'login_failed', `Hub login failed: ${res.status}`);
  return ((await res.json()) as { token: string }).token;
}

const config = async (token?: string): Promise<HubConfig> => ({
  scanningUrl: SCANNING_URL,
  token: token ?? (await login()),
  concurrency: intEnv('HUB_CONCURRENCY', 4),
});

const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

const app = createApp('hub-sim', logger);

app.get('/_faults', async (_req, res) => {
  res.json({ component: COMPONENT, faults: await faults.get(COMPONENT) });
});
app.post('/_faults', async (req, res) => {
  const values = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).parse(req.body);
  await faults.set(COMPONENT, values as Record<string, string | number | boolean>);
  res.json({ component: COMPONENT, faults: await faults.get(COMPONENT) });
});

app.post('/run', async (req, res) => {
  const body = RunBody.parse(req.body);
  const f = await faults.get(COMPONENT);
  const report = await runBatch(await config(body.hubToken), {
    batchId: body.batchId,
    sheets: body.sheets,
    breakAtPct: body.breakAtPct ?? num(f.breakAtPct),
    uploadTwice: body.uploadTwice ?? f.uploadTwice === true,
    unreadableRate: body.unreadableRate ?? num(f.unreadableRate),
    corruptCount: body.corruptCount ?? num(f.corruptCount),
  });
  logger.info({ batchId: body.batchId, passes: report.passes, missingAfter: report.missingAfter }, 'batch run');
  res.json(report);
});

app.post('/resume', async (req, res) => {
  const body = ResumeBody.parse(req.body);
  try {
    res.json(await resumeBatch(await config(body.hubToken), body.batchId));
  } catch (err) {
    if (err instanceof UnknownBatchError) throw new HttpError(404, 'unknown_batch', err.message);
    throw err;
  }
});

finishApp(app, logger);
const server = await startHttp(app, intEnv('PORT', simulatorPorts.hub), logger);
onShutdown(async () => {
  server.close();
  await closeRedis();
}, logger);
