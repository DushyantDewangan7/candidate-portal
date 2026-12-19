import { mulberry32 } from '@ph/platform';
import { Api, loginAs } from './client';

export class ScenarioFailure extends Error {}

/**
 * The payment scenarios inject faults into the payment-gateway simulator, so they need payments to
 * be using it (PAYMENT_GATEWAY=sim, the default), not Dodo Payments test mode.
 */
export async function requireSimGateway(ctx: Ctx): Promise<void> {
  const { gateway } = await ctx.ops.get<{ gateway: string }>('payments', '/gateway');
  if (gateway !== 'sim') {
    throw new ScenarioFailure(`payments is using the "${gateway}" gateway; this scenario needs the simulator. Set PAYMENT_GATEWAY=sim in .env and run: docker compose up -d payments payments-worker`);
  }
}

export interface Ctx {
  seed: number;
  rng: () => number;
  /** Logged-in API clients for the demo roles. */
  as(user: 'ops' | 'controller' | 'expert' | 'finance' | 'helpdesk' | 'invigilator' | 'hub-01' | string): Promise<Api>;
  ops: Api;
  log(msg: string, data?: unknown): void;
  check(cond: unknown, msg: string): void;
  waitFor<T>(label: string, fn: () => Promise<T | false | null | undefined>, opts?: { timeoutMs?: number; intervalMs?: number }): Promise<T>;
  setFaults(component: string, values: Record<string, string | number | boolean | null>): Promise<void>;
  clearFaults(component: string): Promise<void>;
  advanceClock(ms: number): Promise<void>;
  setClock(iso: string): Promise<void>;
  now(): Promise<Date>;
  notes: string[];
}

export async function createCtx(seed: number, verbose = true): Promise<Ctx> {
  const ops = await loginAs('ops');
  const notes: string[] = [];
  const ctx: Ctx = {
    seed,
    rng: mulberry32(seed),
    ops,
    notes,
    as: (u) => loginAs(u),
    log(msg, data) {
      const line = data === undefined ? msg : `${msg} ${JSON.stringify(data)}`;
      notes.push(line);
      if (verbose) console.log(`    · ${line}`);
    },
    check(cond, msg) {
      if (!cond) throw new ScenarioFailure(msg);
      if (verbose) console.log(`    ✓ ${msg}`);
    },
    async waitFor(label, fn, opts = {}) {
      const timeout = opts.timeoutMs ?? 120_000;
      const every = opts.intervalMs ?? 1000;
      const start = Date.now();
      let lastErr: unknown;
      while (Date.now() - start < timeout) {
        try {
          const v = await fn();
          if (v) return v as any;
        } catch (err) {
          lastErr = err;
        }
        await new Promise((r) => setTimeout(r, every));
      }
      throw new ScenarioFailure(`Timed out after ${timeout} ms waiting for: ${label}${lastErr ? ` (last error: ${(lastErr as Error).message})` : ''}`);
    },
    // Every process caches fault switches for 1 s: wait that out so the next step sees the change.
    async setFaults(component, values) {
      await ops.post('ops', `/faults/${component}`, values);
      await new Promise((r) => setTimeout(r, 1300));
    },
    async clearFaults(component) {
      await ops.del('ops', `/faults/${component}`);
      await new Promise((r) => setTimeout(r, 1300));
    },
    async advanceClock(ms) {
      await ops.post('ops', '/clock', { action: 'advance', ms });
      await new Promise((r) => setTimeout(r, 700)); // every process re-reads the clock within 500 ms
    },
    async setClock(iso) {
      await ops.post('ops', '/clock', { action: 'set', iso });
      await new Promise((r) => setTimeout(r, 700));
    },
    async now() {
      const c = await ops.get<{ now: string }>('ops', '/clock');
      return new Date(c.now);
    },
  };
  return ctx;
}

export interface InvariantReport {
  ok: boolean;
  services: Array<{ service: string; ok: boolean; results: Array<{ id: string; name: string; ok: boolean; detail?: string }> }>;
}

export async function checkInvariants(ctx: Ctx): Promise<InvariantReport> {
  return ctx.ops.get<InvariantReport>('ops', '/invariants');
}
