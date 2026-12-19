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

/** QR payload for an admit card: `<cardId>.<signature>`. Admit-cards signs; public-query verifies. */
export function qrToken(cardId: string, secret = process.env.QR_SECRET ?? 'dev-only-qr-secret'): string {
  return `${cardId}.${hmacHex(secret, cardId).slice(0, 24)}`;
}
export function verifyQrToken(token: string, secret = process.env.QR_SECRET ?? 'dev-only-qr-secret'): string | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const cardId = token.slice(0, dot);
  return safeEqual(qrToken(cardId, secret), token) ? cardId : null;
}

/**
 * Department webhook signature: header `x-ph-signature: t=<unix seconds>,v1=<hex>` where
 * v1 = HMAC-SHA256(secret, `${t}.${rawBody}`). Receivers reject bad signatures and timestamps
 * older than their tolerance (replays).
 */
export function signWebhook(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${hmacHex(secret, `${t}.${rawBody}`)}`;
}
export function verifyWebhook(secret: string, rawBody: string, header: string | undefined, toleranceSec = 7 * 24 * 3600, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(nowSec - t) > toleranceSec) return false;
  return safeEqual(hmacHex(secret, `${t}.${rawBody}`), parts.v1);
}

/** Per-department webhook secret (local demo derivation; production would store one per department). */
export function departmentSecret(departmentId: string, base = process.env.DEPT_SECRET_BASE ?? 'dev-only-dept-secret'): string {
  return hmacHex(base, departmentId);
}

/** Alerts for humans (corrupt sheets, dead letters, blocked publication): a capped Redis list ops shows. */
export async function raiseAlert(kind: string, message: string, detail: Record<string, unknown> = {}): Promise<void> {
  const { getRedis } = await import('./redis');
  const entry = JSON.stringify({ at: new Date().toISOString(), kind, message, ...detail });
  await getRedis().multi().lpush('ph:alerts', entry).ltrim('ph:alerts', 0, 999).exec();
}
