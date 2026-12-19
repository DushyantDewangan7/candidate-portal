import { getRedis } from './redis';

/**
 * The one source of time. Ops and tests can move it (publication minute, reconciliation windows,
 * delivery time-outs) without waiting. State lives in Redis so every process agrees;
 * each process re-reads it every 500 ms.
 */
const KEY = 'ph:clock';

interface ClockState {
  offsetMs: number;
  frozenAt: number | null;
}

let state: ClockState = { offsetMs: 0, frozenAt: null };
let timer: NodeJS.Timeout | undefined;

async function load(): Promise<void> {
  try {
    const raw = await getRedis().get(KEY);
    state = raw ? (JSON.parse(raw) as ClockState) : { offsetMs: 0, frozenAt: null };
  } catch {
    /* keep the last known state if Redis is briefly unavailable */
  }
}

async function save(next: ClockState): Promise<void> {
  state = next;
  await getRedis().set(KEY, JSON.stringify(next));
}

export const clock = {
  now(): Date {
    if (state.frozenAt !== null) return new Date(state.frozenAt);
    return new Date(Date.now() + state.offsetMs);
  },
  nowIso(): string {
    return clock.now().toISOString();
  },
  /** Re-read the shared state now (tests call this after changing the clock). */
  async sync(): Promise<void> {
    await load();
  },
  start(): void {
    if (timer) return;
    void load();
    timer = setInterval(() => void load(), 500);
    timer.unref();
  },
  stop(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
  },
  async set(iso: string): Promise<void> {
    const target = new Date(iso).getTime();
    if (Number.isNaN(target)) throw new Error(`Bad time ${iso}`);
    if (state.frozenAt !== null) await save({ offsetMs: target - Date.now(), frozenAt: target });
    else await save({ offsetMs: target - Date.now(), frozenAt: null });
  },
  async advance(ms: number): Promise<void> {
    await load();
    if (state.frozenAt !== null) await save({ ...state, frozenAt: state.frozenAt + ms });
    else await save({ ...state, offsetMs: state.offsetMs + ms });
  },
  async freeze(): Promise<void> {
    await load();
    await save({ ...state, frozenAt: clock.now().getTime() });
  },
  async unfreeze(): Promise<void> {
    await load();
    if (state.frozenAt === null) return;
    await save({ offsetMs: state.frozenAt - Date.now(), frozenAt: null });
  },
  async reset(): Promise<void> {
    await save({ offsetMs: 0, frozenAt: null });
  },
  state(): ClockState {
    return { ...state };
  },
};
