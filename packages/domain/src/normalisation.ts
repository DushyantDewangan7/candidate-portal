/** Statistics in marks (rawQ / 4). `sd` is the population standard deviation. */
export interface ShiftStats {
  mean: number;
  sd: number;
  n: number;
}

export interface NormalisationParams {
  perShift: Record<string, ShiftStats>;
  overall: ShiftStats;
}

interface Acc {
  n: number;
  sumQ: number; // exact: |rawQ| <= a few hundred, n <= millions
  sumSqQ: number; // exact while < 2^53 (600^2 x 9e5 = 3.2e11)
}

/**
 * Mean and population SD per shift and pooled over all rows, in marks.
 * rawQ must be integer quarter-marks, so the sums are exact integers and the result does
 * not depend on row order. Variance = (n*sum(q^2) - sum(q)^2) / (16 n^2), with the
 * numerator computed in BigInt: one rounding step, no float drift.
 * Throws if there are no rows or any shift has SD 0 (normalisation would divide by zero).
 */
export function computeNormalisation(rows: { shiftId: string; rawQ: number }[]): NormalisationParams {
  if (rows.length === 0) throw new Error('Normalisation needs at least one scored sheet');
  const byShift = new Map<string, Acc>();
  const all: Acc = { n: 0, sumQ: 0, sumSqQ: 0 };
  for (const r of rows) {
    if (!Number.isInteger(r.rawQ)) {
      throw new Error(`rawQ must be an integer number of quarter-marks (shift ${r.shiftId}: ${r.rawQ})`);
    }
    let acc = byShift.get(r.shiftId);
    if (!acc) {
      acc = { n: 0, sumQ: 0, sumSqQ: 0 };
      byShift.set(r.shiftId, acc);
    }
    const sq = r.rawQ * r.rawQ;
    acc.n++;
    acc.sumQ += r.rawQ;
    acc.sumSqQ += sq;
    all.n++;
    all.sumQ += r.rawQ;
    all.sumSqQ += sq;
  }
  const entries: [string, ShiftStats][] = [];
  for (const shiftId of [...byShift.keys()].sort()) {
    const stats = statsOf(byShift.get(shiftId)!);
    if (stats.n === 0 || stats.sd === 0) {
      throw new Error(`Shift ${shiftId} has standard deviation 0 (n=${stats.n}); normalisation is blocked`);
    }
    entries.push([shiftId, stats]);
  }
  // fromEntries defines own properties, so no shift id can touch the prototype
  return { perShift: Object.fromEntries(entries), overall: statsOf(all) };
}

function statsOf(a: Acc): ShiftStats {
  if (!Number.isSafeInteger(a.sumSqQ)) throw new Error('Normalisation sums exceed exact integer range');
  const mean = a.sumQ / (4 * a.n);
  const num = BigInt(a.n) * BigInt(a.sumSqQ) - BigInt(a.sumQ) * BigInt(a.sumQ);
  const variance = Number(num) / (16 * a.n * a.n);
  return { mean, sd: Math.sqrt(variance), n: a.n };
}

/**
 * normalised = (raw - shiftMean) / shiftSD * overallSD + overallMean, raw = rawQ / 4,
 * rounded half away from zero to 2 dp.
 */
export function normalise(rawQ: number, shiftId: string, p: NormalisationParams): number {
  if (!Object.prototype.hasOwnProperty.call(p.perShift, shiftId)) {
    throw new Error(`No normalisation parameters for shift ${shiftId}`);
  }
  const s = p.perShift[shiftId];
  const raw = rawQ / 4;
  return round2(((raw - s.mean) / s.sd) * p.overall.sd + p.overall.mean);
}

/**
 * Round half away from zero to 2 dp. The 1e-9 nudge absorbs binary representation error
 * (1.005 is stored as 1.00499999999999989...), so 1.005 -> 1.01 and -1.005 -> -1.01.
 * Never returns -0.
 */
export function round2(x: number): number {
  const r = (Math.sign(x) * Math.round(Math.abs(x) * 100 + 1e-9)) / 100;
  return r === 0 ? 0 : r;
}
