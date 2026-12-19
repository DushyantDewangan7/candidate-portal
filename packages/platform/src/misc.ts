import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hmacHex(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

/** Small seeded PRNG so the seed data and scenario runner repeat exactly from a seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface InvariantResult {
  id: string;
  name: string;
  ok: boolean;
  detail?: string;
}

/** Each service checks its own invariants on its own data: GET /internal/invariants. */
export function invariantsRouter(check: () => Promise<InvariantResult[]>): Router {
  const r = Router();
  r.get('/internal/invariants', async (_req, res) => {
    const results = await check();
    res.json({ ok: results.every((x) => x.ok), results });
  });
  return r;
}

/** Masks a name for public pages: "Kavya Menon" → "K•••• M••••". */
export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0] + '•'.repeat(Math.max(3, w.length - 1)))
    .join(' ');
}
