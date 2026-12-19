import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createHash } from 'node:crypto';
import { sha256Hex, stableStringify } from '../src/index';
import { sha256OfStable } from '../src/hash';

describe('stableStringify', () => {
  it('sorts keys recursively and keeps array order', () => {
    expect(stableStringify({ b: 1, a: { d: [3, 1], c: 'x' } })).toBe('{"a":{"c":"x","d":[3,1]},"b":1}');
  });

  it('gives the same text for objects built in different key orders', () => {
    expect(stableStringify({ x: 1, y: { p: true, q: null } })).toBe(stableStringify({ y: { q: null, p: true }, x: 1 }));
  });

  it('follows JSON rules for undefined, non-finite numbers and toJSON', () => {
    expect(stableStringify({ a: undefined, b: [undefined, NaN, Infinity], c: new Date(0) })).toBe(
      '{"b":[null,null,null],"c":"1970-01-01T00:00:00.000Z"}',
    );
    expect(stableStringify(undefined)).toBe('null');
  });

  it('matches JSON.stringify when keys are already sorted', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(JSON.parse(stableStringify(v))).toEqual(JSON.parse(JSON.stringify(v)));
      }),
      { numRuns: 200 },
    );
  });
});

describe('sha256Hex', () => {
  it('is hex sha-256 of the UTF-8 text', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('परीक्षा')).toBe(createHash('sha256').update('परीक्षा', 'utf8').digest('hex'));
  });

  it('streaming hash equals sha256Hex(stableStringify(v)), including large arrays', () => {
    const big = fc.array(fc.jsonValue({ maxDepth: 2 }), { minLength: 60, maxLength: 300 });
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), big, fc.record({ list: big, other: fc.jsonValue() })), (v) => {
        expect(sha256OfStable(v)).toBe(sha256Hex(stableStringify(v)));
      }),
      { numRuns: 200 },
    );
  });
});
