/** Formatting and defensive data helpers. All times are shown in IST. */

const IST = 'Asia/Kolkata';

function toDate(v: unknown): Date | null {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(typeof v === 'number' ? v : String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function num(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('en-IN') : String(v);
}

export function dec(v: unknown, digits = 2): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : String(v);
}

export function signed(v: number, digits = 2): string {
  const s = dec(Math.abs(v), digits);
  return v > 0 ? `+${s}` : v < 0 ? `−${s}` : s;
}

export function pct(part: unknown, whole: unknown): number {
  const p = Number(part);
  const w = Number(whole);
  if (!Number.isFinite(p) || !Number.isFinite(w) || w <= 0) return 0;
  return Math.max(0, Math.min(100, (p / w) * 100));
}

export function dateTime(v: unknown): string {
  const d = toDate(v);
  if (!d) return v ? String(v) : '—';
  return d.toLocaleString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function dateOnly(v: unknown): string {
  const d = toDate(v);
  if (!d) return v ? String(v) : '—';
  return d.toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' });
}

export function clockTime(v: unknown, seconds = true): string {
  const d = toDate(v);
  if (!d) return v ? String(v) : '—';
  return d.toLocaleTimeString('en-IN', { timeZone: IST, hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false });
}

export function duration(ms: number): string {
  const a = Math.abs(ms);
  if (a < 1000) return `${Math.round(a)} ms`;
  if (a < 60_000) return `${(a / 1000).toFixed(a < 10_000 ? 1 : 0)} s`;
  if (a < 3_600_000) return `${Math.round(a / 60_000)} min`;
  const h = Math.floor(a / 3_600_000);
  if (h < 48) return `${h} h ${Math.round((a % 3_600_000) / 60_000)} min`;
  const d = Math.floor(a / 86_400_000);
  return `${d} days ${Math.round((a % 86_400_000) / 3_600_000)} h`;
}

/** First 4 and last 4 characters of a hash. */
export function shortHash(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  const s = String(v);
  return s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
}

/** "needsGroundFloor" / "NOT_UPHELD" → "Needs ground floor" / "Not upheld". */
export function humanize(v: unknown): string {
  if (v === null || v === undefined) return '—';
  const s = String(v)
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return s ? s[0].toUpperCase() + s.slice(1) : '—';
}

export function yesNo(v: unknown): string {
  return v === true ? 'Yes' : v === false ? 'No' : '—';
}

/** First value that is not null/undefined among the given keys. Supports dotted paths. */
export function pick(obj: any, ...keys: string[]): any {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    let cur: any = obj;
    for (const part of k.split('.')) {
      cur = cur == null ? undefined : cur[part];
    }
    if (cur !== undefined && cur !== null) return cur;
  }
  return undefined;
}

/** The list inside a response, whether it is the array itself or wrapped in an object. */
export function arr<T = any>(v: any, ...keys: string[]): T[] {
  if (Array.isArray(v)) return v as T[];
  if (!v || typeof v !== 'object') return [];
  for (const k of [...keys, 'items', 'rows', 'data', 'results', 'list']) {
    if (Array.isArray(v[k])) return v[k] as T[];
  }
  const arrays = Object.values(v).filter(Array.isArray);
  return arrays.length === 1 ? (arrays[0] as T[]) : [];
}

/** Rupees from an order-like object (amountPaise, amountInr or amount). */
export function rupees(o: any, fallback?: number): string {
  const paise = pick(o, 'amountPaise', 'paise');
  const inr = paise != null ? Number(paise) / 100 : pick(o, 'amountInr', 'amountRupees', 'amount');
  const n = inr != null ? Number(inr) : fallback;
  return n == null || !Number.isFinite(n) ? '—' : `₹${n.toLocaleString('en-IN')}`;
}

export function isScalar(v: unknown): boolean {
  return v === null || ['string', 'number', 'boolean'].includes(typeof v);
}

export function scalarText(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return yesNo(v);
  if (typeof v === 'number') return num(v);
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return dateTime(s);
  return s;
}

/** Datetime-local input value ("2027-01-05T10:00") for an instant, in the browser's zone. */
export function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Message for a 404 "not published yet", with the go-live time in IST when the server gives it. */
export function notPublishedText(e: { message: string; details?: unknown }): string {
  const at = (e.details as any)?.visibleFrom;
  return at ? `Results will be published at ${dateTime(at)} IST.` : `${e.message.replace(/\.$/, '')}.`;
}
