import { createHash } from 'node:crypto';

/**
 * JSON text with object keys sorted (UTF-16 code-unit order) at every level.
 * Otherwise follows JSON.stringify: undefined/functions/symbols are dropped from
 * objects and become null in arrays, non-finite numbers become null, toJSON() is honoured.
 * A top-level value JSON.stringify cannot represent (undefined) gives "null".
 */
export function stableStringify(v: unknown): string {
  return str(v) ?? 'null';
}

/** Lower-case hex SHA-256 of the UTF-8 encoding of `s`. */
export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * Same digest as sha256Hex(stableStringify(v)), but large arrays are streamed into the
 * hash instead of being concatenated into one string (the full allocation input is
 * hundreds of MB of JSON). Internal: used by allocation; not part of the package API.
 */
export function sha256OfStable(v: unknown): string {
  const h = createHash('sha256');
  let buf = '';
  const sink = (s: string) => {
    buf += s;
    if (buf.length >= 1 << 16) {
      h.update(buf, 'utf8');
      buf = '';
    }
  };
  emit(v, sink);
  if (buf.length > 0) h.update(buf, 'utf8');
  return h.digest('hex');
}

const STREAM_MIN = 64;

function isBigArray(v: unknown): v is unknown[] {
  return Array.isArray(v) && v.length > STREAM_MIN && typeof (v as { toJSON?: unknown }).toJSON !== 'function';
}

function isPlainContainer(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && typeof (v as { toJSON?: unknown }).toJSON !== 'function';
}

function emit(v: unknown, sink: (s: string) => void): void {
  if (isBigArray(v)) {
    sink('[');
    for (let i = 0; i < v.length; i++) {
      if (i > 0) sink(',');
      const x = v[i];
      if (isBigArray(x) || isStreamableObject(x)) emit(x, sink);
      else sink(str(x) ?? 'null');
    }
    sink(']');
    return;
  }
  if (isStreamableObject(v)) {
    const keys = Object.keys(v).sort();
    let first = true;
    sink('{');
    for (const k of keys) {
      const x = v[k];
      if (isBigArray(x) || isStreamableObject(x)) {
        sink((first ? '' : ',') + JSON.stringify(k) + ':');
        emit(x, sink);
        first = false;
        continue;
      }
      const s = str(x);
      if (s === undefined) continue;
      sink((first ? '' : ',') + JSON.stringify(k) + ':' + s);
      first = false;
    }
    sink('}');
    return;
  }
  sink(str(v) ?? 'null');
}

function isStreamableObject(v: unknown): v is Record<string, unknown> {
  if (!isPlainContainer(v)) return false;
  for (const k in v) {
    if (Object.prototype.hasOwnProperty.call(v, k) && isBigArray(v[k])) return true;
  }
  return false;
}

function str(v: unknown): string | undefined {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'number':
      return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    case 'boolean':
      return v ? 'true' : 'false';
    case 'bigint':
      throw new TypeError('stableStringify: BigInt values are not supported');
    case 'object': {
      const o = v as { toJSON?: () => unknown } & Record<string, unknown>;
      if (typeof o.toJSON === 'function') return str(o.toJSON());
      if (Array.isArray(o)) {
        let out = '[';
        for (let i = 0; i < o.length; i++) {
          if (i > 0) out += ',';
          out += str(o[i]) ?? 'null';
        }
        return out + ']';
      }
      const keys = Object.keys(o).sort();
      let out = '{';
      let first = true;
      for (const k of keys) {
        const s = str(o[k]);
        if (s === undefined) continue;
        out += (first ? '' : ',') + JSON.stringify(k) + ':' + s;
        first = false;
      }
      return out + '}';
    }
    default:
      return undefined; // undefined, function, symbol
  }
}
