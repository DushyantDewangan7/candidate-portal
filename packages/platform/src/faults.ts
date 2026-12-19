import { getRedis } from './redis';

/**
 * Fault switches, set by ops or the scenario runner, read by workers and simulators.
 * Stored as a Redis hash per component: `ph:faults:<component>`.
 *
 * `crashAfter = n`: the process exits (code 137, like a kill) after its n-th unit of work.
 * The switch clears itself before the crash, so the restarted worker runs normally.
 */
type FaultValues = Record<string, string | number | boolean>;

const cache = new Map<string, { at: number; values: FaultValues }>();
const counters = new Map<string, number>();

function parse(raw: Record<string, string>): FaultValues {
  const out: FaultValues = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === 'true' || v === 'false') out[k] = v === 'true';
    else if (v !== '' && !Number.isNaN(Number(v))) out[k] = Number(v);
    else out[k] = v;
  }
  return out;
}

export const faults = {
  async get(component: string): Promise<FaultValues> {
    const hit = cache.get(component);
    if (hit && Date.now() - hit.at < 1000) return hit.values;
    try {
      const values = parse(await getRedis().hgetall(`ph:faults:${component}`));
      cache.set(component, { at: Date.now(), values });
      return values;
    } catch {
      return hit?.values ?? {};
    }
  },
  async set(component: string, values: FaultValues): Promise<void> {
    const key = `ph:faults:${component}`;
    const entries = Object.entries(values);
    const toDelete = entries.filter(([, v]) => v === null || v === undefined || v === '').map(([k]) => k);
    const toSet = entries.filter(([, v]) => !(v === null || v === undefined || v === ''));
    if (toSet.length) await getRedis().hset(key, Object.fromEntries(toSet.map(([k, v]) => [k, String(v)])));
    if (toDelete.length) await getRedis().hdel(key, ...toDelete);
    cache.delete(component);
  },
  async clear(component: string): Promise<void> {
    await getRedis().del(`ph:faults:${component}`);
    cache.delete(component);
  },
  async list(): Promise<Record<string, FaultValues>> {
    const keys = await getRedis().keys('ph:faults:*');
    const out: Record<string, FaultValues> = {};
    for (const k of keys) out[k.slice('ph:faults:'.length)] = parse(await getRedis().hgetall(k));
    return out;
  },
  /** Counts one unit of work; exits the process when `crashAfter` is reached. */
  async tick(component: string): Promise<void> {
    const f = await faults.get(component);
    const limit = Number(f.crashAfter ?? 0);
    if (!limit) return;
    const n = (counters.get(component) ?? 0) + 1;
    counters.set(component, n);
    if (n >= limit) {
      await getRedis().hdel(`ph:faults:${component}`, 'crashAfter');
      // eslint-disable-next-line no-console
      console.error(`[faults] ${component}: crashAfter=${limit} reached, exiting like a killed worker`);
      process.exit(137);
    }
  },
};
