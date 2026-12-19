import { Redis } from 'ioredis';
import { redisUrl } from './config';

let shared: Redis | undefined;

/** Shared connection for small commands (clock, faults, traces, cache). */
export function getRedis(): Redis {
  if (!shared) {
    shared = new Redis(redisUrl(), { maxRetriesPerRequest: 3, lazyConnect: false });
    shared.on('error', () => {
      /* reconnects on its own; callers see command errors */
    });
  }
  return shared;
}

/** BullMQ wants its own connections with maxRetriesPerRequest = null. */
export function bullConnection(): Redis {
  const c = new Redis(redisUrl(), { maxRetriesPerRequest: null, enableReadyCheck: false });
  c.on('error', () => {});
  return c;
}

export async function closeRedis() {
  if (shared) {
    await shared.quit().catch(() => {});
    shared = undefined;
  }
}
