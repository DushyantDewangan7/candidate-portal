import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { clock, createApp, faults, finishApp, mulberry32, sleep, type Logger } from '@ph/platform';

/**
 * An in-memory messaging vendor (the SMS and WhatsApp simulators share it). Behaviour comes from
 * fault switches (`GET/POST /_faults`, platform `faults` component 'sms' or 'whatsapp'):
 *   ratePerSec     accepted sends in a rolling second; more → 429 with Retry-After
 *   dropRate       share silently lost: accepted, but no delivery receipt ever
 *   failRate       share that gets a FAILED receipt
 *   receiptDelayMs delay before the receipt is posted
 *   down           every send → 503
 *   seed           makes drops and failures repeatable
 */
export interface VendorDefaults {
  ratePerSec: number;
  dropRate: number;
  failRate: number;
  receiptDelayMs: number;
}

export interface SimMessage {
  msgId: string;
  to: string;
  text: string;
  ref: string | null;
  at: string;
  fate: 'DELIVERED' | 'FAILED' | 'DROPPED';
  receiptPosted: boolean;
}

const Send = z.object({ to: z.string().min(3), text: z.string().min(1), ref: z.string().optional() });

export function buildVendorSim(opts: { component: 'sms' | 'whatsapp'; notificationsUrl: string; logger: Logger; defaults: VendorDefaults }) {
  const { component, logger } = opts;
  const prefix = component === 'sms' ? 'sms' : 'wa';
  const state = {
    messages: [] as SimMessage[],
    byTo: new Map<string, SimMessage[]>(),
    byRef: new Map<string, number>(),
    accepted: 0,
    rejected429: 0,
    rejectedDown: 0,
    dropped: 0,
    receiptsPosted: 0,
    receiptsFailed: 0,
    pendingReceipts: 0,
    nextId: 1,
  };
  // The rate limit is the vendor's physical throughput, so it runs on real time, not the shared
  // (movable) clock: a frozen or advanced clock must not change how many sends fit in a second.
  const window: number[] = [];
  let rng: () => number = Math.random;
  let seededWith: number | undefined;

  const settings = async () => {
    const f = await faults.get(component);
    const num = (k: string, d: number) => (f[k] === undefined ? d : Number(f[k]));
    const seed = f.seed === undefined ? undefined : Number(f.seed);
    if (seed !== seededWith) {
      seededWith = seed;
      rng = seed === undefined ? Math.random : mulberry32(seed);
    }
    return {
      ratePerSec: num('ratePerSec', num('rate', opts.defaults.ratePerSec)),
      dropRate: num('dropRate', opts.defaults.dropRate),
      failRate: num('failRate', opts.defaults.failRate),
      receiptDelayMs: num('receiptDelayMs', num('dlrDelayMs', opts.defaults.receiptDelayMs)),
      down: f.down === true,
    };
  };

  /** Vendors retry receipts a few times when the customer's endpoint is unavailable. */
  const postReceipt = async (m: SimMessage) => {
    const body = JSON.stringify({ vendorMsgId: m.msgId, status: m.fate, at: clock.nowIso(), ref: m.ref ?? undefined });
    try {
      for (let i = 0; i < 5; i++) {
        try {
          const res = await fetch(`${opts.notificationsUrl}/dlr/${component}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
          if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
            if (res.ok) {
              m.receiptPosted = true;
              state.receiptsPosted++;
            } else state.receiptsFailed++;
            return;
          }
        } catch {
          /* endpoint down: retry */
        }
        await sleep(1000);
      }
      state.receiptsFailed++;
    } finally {
      state.pendingReceipts--;
    }
  };

  const app = createApp(`${component}-sim`, logger);

  app.post('/send', async (req, res) => {
    const s = await settings();
    if (s.down) {
      state.rejectedDown++;
      res.status(503).json({ error: 'vendor_down' });
      return;
    }
    const nowMs = performance.now();
    while (window.length && window[0] <= nowMs - 1000) window.shift();
    if (window.length >= s.ratePerSec) {
      state.rejected429++;
      res.setHeader('retry-after', '1');
      res.status(429).json({ error: 'rate_limited', limitPerSec: s.ratePerSec });
      return;
    }
    const body = Send.parse(req.body);
    window.push(nowMs);
    const roll = rng();
    const fate: SimMessage['fate'] = roll < s.dropRate ? 'DROPPED' : roll < s.dropRate + s.failRate ? 'FAILED' : 'DELIVERED';
    const m: SimMessage = { msgId: `${prefix}_${state.nextId++}`, to: body.to, text: body.text, ref: body.ref ?? null, at: clock.nowIso(), fate, receiptPosted: false };
    state.messages.push(m);
    state.byTo.set(m.to, [...(state.byTo.get(m.to) ?? []), m]);
    if (m.ref) state.byRef.set(m.ref, (state.byRef.get(m.ref) ?? 0) + 1);
    state.accepted++;
    if (fate === 'DROPPED') state.dropped++;
    else {
      state.pendingReceipts++;
      setTimeout(() => void postReceipt(m), s.receiptDelayMs);
    }
    res.status(202).json({ msgId: m.msgId });
  });

  const stats = () => ({
    accepted: state.accepted,
    rejected429: state.rejected429,
    rejectedDown: state.rejectedDown,
    dropped: state.dropped,
    failed: state.messages.filter((m) => m.fate === 'FAILED').length,
    receiptsPosted: state.receiptsPosted,
    receiptsFailed: state.receiptsFailed,
    pendingReceipts: state.pendingReceipts,
    recipients: state.byTo.size,
    recipientsMessagedTwice: [...state.byTo.values()].filter((l) => l.length > 1).length,
    refsSentTwice: [...state.byRef.values()].filter((n) => n > 1).length,
  });

  app.get('/_stats', (_req, res) => {
    res.json(stats());
  });
  app.get('/_messages', (req, res) => {
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    const list = to ? state.byTo.get(to) ?? [] : state.messages.slice(-500);
    res.json({ messages: list });
  });
  app.get('/_faults', async (_req, res) => {
    res.json(await faults.get(component));
  });
  app.post('/_faults', async (req, res) => {
    await faults.set(component, req.body ?? {});
    res.json(await faults.get(component));
  });
  app.post('/_reset', (_req, res) => {
    reset();
    res.json({ ok: true });
  });
  finishApp(app, logger);

  function reset() {
    state.messages = [];
    state.byTo.clear();
    state.byRef.clear();
    state.accepted = state.rejected429 = state.rejectedDown = state.dropped = state.receiptsPosted = state.receiptsFailed = 0;
    state.nextId = 1;
    window.length = 0;
  }

  /** Resolves once every scheduled receipt has been posted (tests). */
  async function idle(timeoutMs = 15_000) {
    const until = performance.now() + timeoutMs;
    while (state.pendingReceipts > 0) {
      if (performance.now() > until) throw new Error(`${component} sim: ${state.pendingReceipts} receipts still pending`);
      await sleep(20);
    }
  }

  return { app, state, stats, reset, idle };
}

export type VendorSim = ReturnType<typeof buildVendorSim>;
