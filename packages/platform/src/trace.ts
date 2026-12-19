import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { getRedis } from './redis';

interface TraceContext {
  traceId: string;
}

const als = new AsyncLocalStorage<TraceContext>();
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

export function newTraceId(): string {
  const bytes = randomBytes(12);
  let s = 'tr_';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return s;
}

export function runWithTrace<T>(traceId: string, fn: () => T): T {
  return als.run({ traceId }, fn);
}

export function currentTraceId(): string {
  return als.getStore()?.traceId ?? 'tr_none';
}

let serviceLabel = process.env.SERVICE_NAME ?? 'unknown';
export function setTraceService(name: string) {
  serviceLabel = name;
}

/**
 * Appends a span to `trace:<id>` so ops can show one request, job or event across services.
 * Fire-and-forget: tracing must never fail the work it describes.
 */
export function recordSpan(name: string, detail?: Record<string, unknown>): void {
  const traceId = currentTraceId();
  if (traceId === 'tr_none') return;
  const key = `trace:${traceId}`;
  const span = JSON.stringify({ at: new Date().toISOString(), service: serviceLabel, name, ...(detail ?? {}) });
  const r = getRedis();
  r.multi().rpush(key, span).ltrim(key, -500, -1).expire(key, 7 * 24 * 3600).exec().catch(() => {});
}

export async function readTrace(traceId: string): Promise<unknown[]> {
  const items = await getRedis().lrange(`trace:${traceId}`, 0, -1);
  return items.map((s) => JSON.parse(s)).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}
