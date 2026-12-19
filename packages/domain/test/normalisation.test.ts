import { describe, expect, it } from 'vitest';
import { computeNormalisation, normalise, round2 } from '../src/index';

/*
 * Three-shift fixture (marks; rawQ = marks x 4).
 *
 *   S1 marks {2,4,4,4,5,5,7,9}             mean 5,  population SD 2
 *        (deviations -3,-1,-1,-1,0,0,2,4 -> squares 9+1+1+1+0+0+4+16 = 32; 32/8 = 4; sqrt 4 = 2)
 *   S2 = S1 x 2 + 10 -> {14,18,18,18,20,20,24,28}   mean 20, SD 4
 *   S3 = S1 x 3      -> {6,12,12,12,15,15,21,27}    mean 15, SD 6
 *
 * Overall (24 rows pooled):
 *   mean = (8*5 + 8*20 + 8*15) / 24 = 320 / 24 = 40/3 = 13.3333...
 *   variance = mean within-shift variance + variance of the shift means (equal n)
 *            = (4 + 16 + 36)/3 + ((5-40/3)^2 + (20-40/3)^2 + (15-40/3)^2)/3
 *            = 56/3 + (625/9 + 400/9 + 25/9)/3 = 168/9 + 350/9 = 518/9
 *   SD = sqrt(518)/3 = 22.759613.../3 = 7.586538...
 *
 * normalised = (raw - shiftMean) / shiftSD * 7.586538 + 13.333333
 *   S1 raw 9  : z = (9-5)/2   =  2.0 -> 15.173076 + 13.333333 = 28.506409 -> 28.51
 *   S2 raw 28 : z = (28-20)/4 =  2.0 -> 28.51 (same relative position, same mark)
 *   S3 raw 27 : z = (27-15)/6 =  2.0 -> 28.51
 *   S1 raw 2  : z = (2-5)/2   = -1.5 -> -11.379807 + 13.333333 = 1.953526 -> 1.95
 *   S2 raw 20 : z = 0                -> 13.33
 *   S3 raw 12 : z = (12-15)/6 = -0.5 -> -3.793269 + 13.333333 = 9.540064 -> 9.54
 *   S2 raw 14 : z = (14-20)/4 = -1.5 -> 1.95
 */
const base = [2, 4, 4, 4, 5, 5, 7, 9];
const fixture = [
  ...base.map((m) => ({ shiftId: 'S1', rawQ: m * 4 })),
  ...base.map((m) => ({ shiftId: 'S2', rawQ: (m * 2 + 10) * 4 })),
  ...base.map((m) => ({ shiftId: 'S3', rawQ: m * 3 * 4 })),
];

describe('normalisation', () => {
  it('computes per-shift and pooled population statistics in marks', () => {
    const p = computeNormalisation(fixture);
    expect(p.perShift.S1).toEqual({ mean: 5, sd: 2, n: 8 });
    expect(p.perShift.S2).toEqual({ mean: 20, sd: 4, n: 8 });
    expect(p.perShift.S3).toEqual({ mean: 15, sd: 6, n: 8 });
    expect(p.overall.n).toBe(24);
    expect(p.overall.mean).toBeCloseTo(40 / 3, 12);
    expect(p.overall.sd).toBeCloseTo(Math.sqrt(518) / 3, 12);
  });

  it('brief formula on the 3-shift fixture gives the hand-computed 2 dp values', () => {
    const p = computeNormalisation(fixture);
    expect(normalise(9 * 4, 'S1', p)).toBe(28.51);
    expect(normalise(28 * 4, 'S2', p)).toBe(28.51);
    expect(normalise(27 * 4, 'S3', p)).toBe(28.51);
    expect(normalise(2 * 4, 'S1', p)).toBe(1.95);
    expect(normalise(20 * 4, 'S2', p)).toBe(13.33);
    expect(normalise(12 * 4, 'S3', p)).toBe(9.54);
    expect(normalise(14 * 4, 'S2', p)).toBe(1.95);
  });

  it('is independent of row order', () => {
    const a = computeNormalisation(fixture);
    const b = computeNormalisation([...fixture].reverse());
    expect(b).toEqual(a);
  });

  it('0.005 rounds away from zero', () => {
    expect(round2(0.005)).toBe(0.01);
    expect(round2(-0.005)).toBe(-0.01);
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2.675)).toBe(2.68);
    expect(round2(0.004999)).toBe(0);
    expect(round2(12.344)).toBe(12.34);
    expect(Object.is(round2(-0.001), 0)).toBe(true);
  });

  it('sd 0 throws', () => {
    const rows = [
      ...fixture,
      { shiftId: 'S4', rawQ: 40 },
      { shiftId: 'S4', rawQ: 40 },
    ];
    expect(() => computeNormalisation(rows)).toThrow(/S4/);
  });

  it('unknown shift throws', () => {
    const p = computeNormalisation(fixture);
    expect(() => normalise(40, 'S9', p)).toThrow(/S9/);
  });

  it('no rows throws', () => {
    expect(() => computeNormalisation([])).toThrow();
  });
});
