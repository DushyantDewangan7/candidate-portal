import { getRedis, mulberry32, sha256 } from '@ph/platform';
import { corruptSheetBytes, renderSheetSvg } from './sheet';

/**
 * The scanning hub, as the scanning service sees it: registers a batch manifest, then PUTs one
 * image per sheet. It can break the connection part-way (breakAtPct), resume by asking the
 * service what is missing, and send the whole batch twice.
 */

export interface HubSheet {
  serial: string;
  candidateId: string;
  shiftId: string;
  responses: string;
  readable?: boolean;
  corrupt?: boolean;
}

interface ResolvedSheet extends Required<HubSheet> {}

export interface HubConfig {
  scanningUrl: string;
  token: string;
  concurrency?: number;
}

export interface RunOptions {
  batchId: string;
  sheets: HubSheet[];
  breakAtPct?: number;
  uploadTwice?: boolean;
  /** Share of sheets (without an explicit `readable`) the machine will not be able to read. */
  unreadableRate?: number;
  /** The first N sheets (without an explicit `corrupt`) are corrupt files. */
  corruptCount?: number;
}

export interface PassReport {
  attempted: number;
  statuses: Record<string, number>;
  /** The connection "broke" (breakAtPct) or a request failed at the network level. */
  broken: boolean;
}

export interface RunReport {
  batchId: string;
  total: number;
  manifest: number;
  passes: PassReport[];
  missingAfter: number;
}

const specKey = (batchId: string) => `ph:hub:batch:${batchId}`;

export class UnknownBatchError extends Error {}

export function imageOf(s: ResolvedSheet): Buffer {
  if (s.corrupt) return corruptSheetBytes(s.serial);
  return Buffer.from(renderSheetSvg({ serial: s.serial, candidateId: s.candidateId, shiftId: s.shiftId, responses: s.responses, readable: s.readable }));
}

/** Decides each sheet's fate once and remembers it, so a resume sends byte-identical images. */
function resolve(opts: RunOptions): ResolvedSheet[] {
  let seed = 0;
  for (const c of opts.batchId) seed = (Math.imul(seed, 31) + c.charCodeAt(0)) >>> 0;
  const rng = mulberry32(seed);
  const rate = opts.unreadableRate ?? 0;
  let corruptLeft = opts.corruptCount ?? 0;
  return opts.sheets.map((s) => {
    const roll = rng();
    let corrupt = s.corrupt;
    if (corrupt === undefined) {
      corrupt = corruptLeft > 0;
      if (corrupt) corruptLeft--;
    }
    return { ...s, readable: s.readable ?? !(roll < rate), corrupt };
  });
}

async function call(cfg: HubConfig, method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<Response> {
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body);
  return fetch(`${cfg.scanningUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.token}`, ...(payload !== undefined ? { 'content-type': contentType } : {}) },
    body: payload,
  });
}

async function registerManifest(cfg: HubConfig, batchId: string, list: ResolvedSheet[], images: Map<string, Buffer>): Promise<number> {
  const res = await call(cfg, 'POST', '/batches', { batchId, sheets: list.map((s) => ({ serial: s.serial, sha256: sha256(images.get(s.serial)!) })) });
  if (res.status !== 200 && res.status !== 201) throw new Error(`manifest for ${batchId} refused: ${res.status} ${await res.text()}`);
  return res.status;
}

/** PUTs the first `limit` sheets of `list`, `concurrency` at a time. */
async function uploadPass(cfg: HubConfig, batchId: string, list: ResolvedSheet[], images: Map<string, Buffer>, limit: number): Promise<PassReport> {
  const report: PassReport = { attempted: 0, statuses: {}, broken: limit < list.length };
  let next = 0;
  let networkDown = false;
  const lane = async () => {
    while (!networkDown && next < limit) {
      const s = list[next++];
      report.attempted++;
      try {
        const res = await call(cfg, 'PUT', `/batches/${encodeURIComponent(batchId)}/sheets/${encodeURIComponent(s.serial)}`, images.get(s.serial)!, 'image/svg+xml');
        await res.arrayBuffer();
        report.statuses[res.status] = (report.statuses[res.status] ?? 0) + 1;
      } catch {
        networkDown = true; // a real hub stops and resumes later from /missing
        report.broken = true;
        report.statuses.network = (report.statuses.network ?? 0) + 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, cfg.concurrency ?? 4) }, lane));
  return report;
}

async function missingCount(cfg: HubConfig, batchId: string): Promise<{ count: number; missing: string[] }> {
  const res = await call(cfg, 'GET', `/batches/${encodeURIComponent(batchId)}/missing`);
  if (res.status !== 200) throw new Error(`missing list for ${batchId}: ${res.status} ${await res.text()}`);
  return (await res.json()) as { count: number; missing: string[] };
}

export async function runBatch(cfg: HubConfig, opts: RunOptions): Promise<RunReport> {
  const list = resolve(opts);
  await getRedis().set(specKey(opts.batchId), JSON.stringify(list), 'EX', 7 * 24 * 3600);
  const images = new Map(list.map((s) => [s.serial, imageOf(s)]));
  const manifest = await registerManifest(cfg, opts.batchId, list, images);
  const pct = Math.min(Math.max(opts.breakAtPct ?? 100, 0), 100);
  const passes = [await uploadPass(cfg, opts.batchId, list, images, Math.floor((list.length * pct) / 100))];
  if (opts.uploadTwice) {
    // The whole batch again, manifest included: what a hub operator does after a crash.
    await registerManifest(cfg, opts.batchId, list, images);
    passes.push(await uploadPass(cfg, opts.batchId, list, images, list.length));
  }
  const { count } = await missingCount(cfg, opts.batchId);
  return { batchId: opts.batchId, total: list.length, manifest, passes, missingAfter: count };
}

/** Resume after a break: ask the service what is missing and send only that. */
export async function resumeBatch(cfg: HubConfig, batchId: string): Promise<{ batchId: string; asked: number; pass: PassReport; missingAfter: number }> {
  const raw = await getRedis().get(specKey(batchId));
  if (!raw) throw new UnknownBatchError(`hub has no record of batch ${batchId}; start it with /run`);
  const list = JSON.parse(raw) as ResolvedSheet[];
  const { missing } = await missingCount(cfg, batchId);
  const wanted = new Set(missing);
  const todo = list.filter((s) => wanted.has(s.serial));
  const images = new Map(todo.map((s) => [s.serial, imageOf(s)]));
  const pass = await uploadPass(cfg, batchId, todo, images, todo.length);
  const after = await missingCount(cfg, batchId);
  return { batchId, asked: missing.length, pass, missingAfter: after.count };
}
