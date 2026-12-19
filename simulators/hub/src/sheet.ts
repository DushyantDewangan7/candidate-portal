/**
 * The simulated OMR answer sheet. Read this before trusting anything called "reading" here.
 *
 * A real scanning hub sends a scanned bitmap (TIFF/JPEG) and an OMR engine finds the bubbles
 * optically. We do not do optical recognition. Our "image" is an SVG that:
 *   - draws the 150-question bubble grid with the marks, so a person in the review screen can
 *     read the answers the same way they would read a scan, and
 *   - carries the marks in machine-readable form in `<metadata id="omr">{…}</metadata>`.
 * The scan worker's "reader" just parses that JSON. Everything around it (manifest, dedupe by
 * serial + hash, retries, quarantine, the review queue, attendance checks) is real; the optics
 * are not.
 *
 * `readable: false` stands for a sheet the machine could not read (marks too faint, smudges):
 * the marks are drawn faintly for the person, and the worker must ignore `responses` and send
 * the sheet to human review. Anything that does not parse is a corrupt file.
 *
 * This module is the single definition of the format: the hub simulator renders with it and the
 * scanning service parses with it (relative import), so the two cannot drift.
 */

export const QUESTIONS = 150;
export const SERIAL_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** One char per question: A–D marked, '-' blank, '*' more than one bubble marked. */
export const RESPONSES_RE = /^[ABCD*-]{150}$/;

export interface SheetData {
  serial: string;
  candidateId: string;
  shiftId: string;
  responses: string;
  readable: boolean;
}

export type ParseResult = { ok: true; sheet: SheetData } | { ok: false; error: string };

const W = 840;
const H = 1188;
const COLS = 5;
const ROWS = QUESTIONS / COLS;
const OPTIONS = ['A', 'B', 'C', 'D'] as const;

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** JSON that is also safe inside an XML element: no raw <, > or &. */
const xmlSafeJson = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

/** Which bubbles a response char fills. '*' fills two, as a candidate who changed their mind would. */
function marked(ch: string): string[] {
  if (ch === '*') return ['A', 'C'];
  return OPTIONS.includes(ch as (typeof OPTIONS)[number]) ? [ch] : [];
}

export function renderSheetSvg(d: SheetData): string {
  const ink = '#1a1a17';
  const mark = d.readable ? ink : '#c8c4b8'; // unreadable: pencil too faint for the reader, still legible to a person
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  parts.push(`<metadata id="omr">${xmlSafeJson({ serial: d.serial, candidateId: d.candidateId, shiftId: d.shiftId, responses: d.responses, readable: d.readable })}</metadata>`);
  parts.push(`<rect width="${W}" height="${H}" fill="#fbfaf5"/>`);
  // Timing marks in the corners, as on a printed OMR form.
  for (const [x, y] of [[16, 16], [W - 36, 16], [16, H - 36], [W - 36, H - 36]]) parts.push(`<rect x="${x}" y="${y}" width="20" height="20" fill="${ink}"/>`);
  parts.push(`<g font-family="IBM Plex Mono, monospace" fill="${ink}">`);
  parts.push(`<text x="60" y="58" font-size="20" font-family="Source Serif 4, serif">ParikshaHub OMR answer sheet</text>`);
  parts.push(`<text x="60" y="92" font-size="14">Serial ${xml(d.serial)}</text>`);
  parts.push(`<text x="330" y="92" font-size="14">Roll no ${xml(d.candidateId)}</text>`);
  parts.push(`<text x="600" y="92" font-size="14">Shift ${xml(d.shiftId)}</text>`);
  parts.push(`<line x1="60" y1="110" x2="${W - 60}" y2="110" stroke="${ink}" stroke-width="1"/>`);
  if (!d.readable) parts.push(`<rect x="60" y="120" width="${W - 120}" height="1040" fill="#8a8578" opacity="0.08"/>`);
  for (let q = 0; q < QUESTIONS; q++) {
    const col = Math.floor(q / ROWS);
    const row = q % ROWS;
    const x = 60 + col * 148;
    const y = 150 + row * 34;
    const fills = marked(d.responses[q] ?? '-');
    parts.push(`<text x="${x}" y="${y + 5}" font-size="12">${String(q + 1).padStart(3, '0')}</text>`);
    OPTIONS.forEach((o, i) => {
      const cx = x + 44 + i * 24;
      const on = fills.includes(o);
      parts.push(`<circle cx="${cx}" cy="${y}" r="8" fill="${on ? mark : 'none'}" stroke="${ink}" stroke-width="1"/>`);
      if (!on) parts.push(`<text x="${cx - 3.5}" y="${y + 3.5}" font-size="9">${o}</text>`);
    });
  }
  parts.push('</g></svg>');
  return parts.join('');
}

/**
 * The scan worker's "reader". Returns ok:false for anything that is not a complete sheet SVG
 * with valid OMR metadata; the caller treats that as a corrupt file.
 */
export function parseSheetSvg(buf: Buffer | string): ParseResult {
  const text = typeof buf === 'string' ? buf : buf.toString('utf8');
  if (!/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/.test(text) || !/<\/svg>\s*$/.test(text)) return { ok: false, error: 'not a complete SVG document' };
  const m = /<metadata id="omr">([\s\S]*?)<\/metadata>/.exec(text);
  if (!m) return { ok: false, error: 'no OMR metadata' };
  let data: any;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return { ok: false, error: 'OMR metadata is not JSON' };
  }
  if (!data || typeof data !== 'object') return { ok: false, error: 'OMR metadata is not an object' };
  if (typeof data.serial !== 'string' || !SERIAL_RE.test(data.serial)) return { ok: false, error: 'bad serial' };
  if (typeof data.candidateId !== 'string' || !data.candidateId) return { ok: false, error: 'bad candidateId' };
  if (typeof data.shiftId !== 'string' || !data.shiftId) return { ok: false, error: 'bad shiftId' };
  if (typeof data.readable !== 'boolean') return { ok: false, error: 'bad readable flag' };
  // An unreadable sheet's responses are not trusted (the machine could not read them).
  if (data.readable && (typeof data.responses !== 'string' || !RESPONSES_RE.test(data.responses))) return { ok: false, error: 'bad responses' };
  return {
    ok: true,
    sheet: { serial: data.serial, candidateId: data.candidateId, shiftId: data.shiftId, responses: typeof data.responses === 'string' ? data.responses : '', readable: data.readable },
  };
}

/**
 * What a scanner fault produces: the start of an SVG, then garbage, cut off. Deterministic per
 * serial so a re-upload of the same corrupt scan has the same hash.
 */
export function corruptSheetBytes(serial: string): Buffer {
  let h = 2166136261;
  for (const c of serial) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const noise = Buffer.alloc(512);
  for (let i = 0; i < noise.length; i++) {
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995) >>> 0;
    noise[i] = h & 0xff;
  }
  return Buffer.concat([Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#fbfaf5"/><g>`), noise]);
}
