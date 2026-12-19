import { sha256OfStable } from './hash';

export interface AllocCandidate {
  id: string;
  /** ISO 8601 timestamp of the confirmed application. */
  submittedAt: string;
  districtPrefs: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface AllocSeat {
  id: string;
  centreId: string;
  district: string;
  shiftId: string;
  seatNo: number;
  groundFloor: boolean;
  scribeOk: boolean;
}

export interface Assignment {
  candidateId: string;
  seatId: string;
}

export class InsufficientCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsufficientCapacityError';
  }
}

/*
 * Seat classes. A scribe candidate needs a ground-floor seat that is also scribe-capable.
 *   N: not ground floor (a scribe-capable seat upstairs is still N: nobody accessible can use it)
 *   G: ground floor, no scribe
 *   S: ground floor and scribe-capable
 * Tiers, tried in order inside each district (or district + shift) scope:
 *   scribe candidate        S
 *   ground-floor candidate  G, then S only while S seats exceed the scribe candidates still waiting
 *   everyone else           N, then G, then S (accessible seats are used only when nothing else is left)
 */
const N = 0;
const G = 1;
const S = 2;
const CLASSES = 3;
const TIERS_SCRIBE = [S];
const TIERS_GROUND = [G, S];
const TIERS_NORMAL = [N, G, S];

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------- input preparation

interface Candidates {
  /** Projected copies, sorted by id. Index into this array = candidate index. */
  byId: AllocCandidate[];
  /** Processing order: accessibility needs first, then submittedAt, then id. */
  order: Int32Array;
  scribeDemand: number;
}

function prepareCandidates(list: readonly AllocCandidate[]): Candidates {
  const byId = list.map((c): AllocCandidate => {
    if (typeof c.id !== 'string' || c.id.length === 0) throw new Error('Candidate without an id');
    if (!Array.isArray(c.districtPrefs)) throw new Error(`Candidate ${c.id} has no districtPrefs array`);
    return {
      id: c.id,
      submittedAt: c.submittedAt,
      districtPrefs: [...c.districtPrefs],
      needsGroundFloor: c.needsGroundFloor === true,
      needsScribe: c.needsScribe === true,
    };
  });
  byId.sort((a, b) => cmpStr(a.id, b.id));
  const n = byId.length;
  const ts = new Float64Array(n);
  const later = new Uint8Array(n); // 0 = accessibility needs (goes first), 1 = everyone else
  let scribeDemand = 0;
  for (let i = 0; i < n; i++) {
    const c = byId[i];
    if (i > 0 && c.id === byId[i - 1].id) throw new Error(`Duplicate candidate id ${c.id}`);
    const t = Date.parse(c.submittedAt);
    if (Number.isNaN(t)) throw new Error(`Candidate ${c.id} has an invalid submittedAt ${JSON.stringify(c.submittedAt)}`);
    ts[i] = t;
    later[i] = c.needsGroundFloor || c.needsScribe ? 0 : 1;
    if (c.needsScribe) scribeDemand++;
  }
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  // index order is id order, so the last key is the id tie-break
  order.sort((a, b) => later[a] - later[b] || ts[a] - ts[b] || a - b);
  return { byId, order, scribeDemand };
}

function seatClass(s: AllocSeat): number {
  return s.groundFloor ? (s.scribeOk ? S : G) : N;
}

/** Free seats grouped into buckets (district, centre, shift), each split by class. */
class SeatPool {
  /** Projected copies, sorted by id. */
  readonly seats: AllocSeat[];
  readonly districts: string[];
  readonly districtIndex = new Map<string, number>();
  readonly shifts: string[];
  readonly shiftIndex = new Map<string, number>();
  readonly bucketCount: number;
  readonly bucketDistrict: Int32Array;
  readonly bucketShift: Int32Array;
  /** Per group (bucket * CLASSES + class): free seats are seatOrder[ptr[g] .. end[g]) in seatNo order. */
  private readonly ptr: Int32Array;
  private readonly end: Int32Array;
  private readonly seatOrder: Int32Array;
  readonly classTotal = [0, 0, 0];

  constructor(list: readonly AllocSeat[]) {
    const seats = list.map(
      (s): AllocSeat => ({
        id: s.id,
        centreId: s.centreId,
        district: s.district,
        shiftId: s.shiftId,
        seatNo: s.seatNo,
        groundFloor: s.groundFloor === true,
        scribeOk: s.scribeOk === true,
      }),
    );
    seats.sort((a, b) => cmpStr(a.id, b.id));
    const m = seats.length;
    for (let i = 0; i < m; i++) {
      const s = seats[i];
      if (typeof s.id !== 'string' || s.id.length === 0) throw new Error('Seat without an id');
      if (i > 0 && s.id === seats[i - 1].id) throw new Error(`Duplicate seat id ${s.id}`);
      if (!Number.isFinite(s.seatNo)) throw new Error(`Seat ${s.id} has an invalid seatNo`);
    }
    this.seats = seats;

    // buckets, numbered in (district, centreId, shiftId) order
    const tmpIndex = new Map<string, number>();
    const tuples: { district: string; centreId: string; shiftId: string; tmp: number }[] = [];
    const seatTmp = new Int32Array(m);
    const districtSet = new Set<string>();
    const shiftSet = new Set<string>();
    for (let i = 0; i < m; i++) {
      const s = seats[i];
      const key = `${s.district}\u0000${s.centreId}\u0000${s.shiftId}`;
      let t = tmpIndex.get(key);
      if (t === undefined) {
        t = tuples.length;
        tmpIndex.set(key, t);
        tuples.push({ district: s.district, centreId: s.centreId, shiftId: s.shiftId, tmp: t });
        districtSet.add(s.district);
        shiftSet.add(s.shiftId);
      }
      seatTmp[i] = t;
    }
    tuples.sort((a, b) => cmpStr(a.district, b.district) || cmpStr(a.centreId, b.centreId) || cmpStr(a.shiftId, b.shiftId));
    this.districts = [...districtSet].sort(cmpStr);
    this.districts.forEach((d, i) => this.districtIndex.set(d, i));
    this.shifts = [...shiftSet].sort(cmpStr);
    this.shifts.forEach((s, i) => this.shiftIndex.set(s, i));

    const B = tuples.length;
    this.bucketCount = B;
    this.bucketDistrict = new Int32Array(B);
    this.bucketShift = new Int32Array(B);
    const finalOf = new Int32Array(B);
    tuples.forEach((t, b) => {
      finalOf[t.tmp] = b;
      this.bucketDistrict[b] = this.districtIndex.get(t.district)!;
      this.bucketShift[b] = this.shiftIndex.get(t.shiftId)!;
    });

    // counting sort of seats into groups, then seatNo order (id order breaks ties) inside each group
    const groups = B * CLASSES;
    const seatGroup = new Int32Array(m);
    const count = new Int32Array(groups);
    for (let i = 0; i < m; i++) {
      const cls = seatClass(seats[i]);
      const g = finalOf[seatTmp[i]] * CLASSES + cls;
      seatGroup[i] = g;
      count[g]++;
      this.classTotal[cls]++;
    }
    this.ptr = new Int32Array(groups);
    this.end = new Int32Array(groups);
    let off = 0;
    for (let g = 0; g < groups; g++) {
      this.ptr[g] = off;
      off += count[g];
      this.end[g] = off;
    }
    const fill = this.ptr.slice();
    this.seatOrder = new Int32Array(m);
    for (let i = 0; i < m; i++) this.seatOrder[fill[seatGroup[i]]++] = i;
    const seatNo = new Float64Array(m);
    for (let i = 0; i < m; i++) seatNo[i] = seats[i].seatNo;
    for (let g = 0; g < groups; g++) {
      if (this.end[g] - this.ptr[g] > 1) {
        this.seatOrder.subarray(this.ptr[g], this.end[g]).sort((a, b) => seatNo[a] - seatNo[b] || a - b);
      }
    }
  }

  remaining(bucket: number, cls: number): number {
    const g = bucket * CLASSES + cls;
    return this.end[g] - this.ptr[g];
  }

  /** Takes the lowest-numbered free seat of `cls` in `bucket`; returns its index in `seats`. */
  take(bucket: number, cls: number): number {
    this.classTotal[cls]--;
    return this.seatOrder[this.ptr[bucket * CLASSES + cls]++];
  }
}

/**
 * Max-heap of buckets for one scope and seat class, ordered by remaining seats of that
 * class desc, then bucket number asc (= centreId asc, shiftId asc).
 * Keys only ever decrease (seats are taken, never returned), so stale keys are corrected
 * lazily when they reach the root: the first root whose key is current is the true maximum.
 */
class BucketHeap {
  private readonly items: number[] = [];
  private readonly keys: number[] = [];

  constructor(
    private readonly pool: SeatPool,
    private readonly cls: number,
  ) {}

  add(bucket: number): void {
    const k = this.pool.remaining(bucket, this.cls);
    if (k === 0) return;
    this.items.push(bucket);
    this.keys.push(k);
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.before(i, p)) break;
      this.swap(i, p);
      i = p;
    }
  }

  /** Best bucket with at least one free seat of this class, or -1. */
  peek(): number {
    const { items, keys } = this;
    while (items.length > 0) {
      const actual = this.pool.remaining(items[0], this.cls);
      if (actual === keys[0]) return items[0];
      if (actual === 0) {
        const lastItem = items.pop()!;
        const lastKey = keys.pop()!;
        if (items.length === 0) break;
        items[0] = lastItem;
        keys[0] = lastKey;
      } else {
        keys[0] = actual;
      }
      this.siftDown(0);
    }
    return -1;
  }

  private before(i: number, j: number): boolean {
    const ki = this.keys[i];
    const kj = this.keys[j];
    return ki > kj || (ki === kj && this.items[i] < this.items[j]);
  }

  private swap(i: number, j: number): void {
    const { items, keys } = this;
    const ti = items[i];
    items[i] = items[j];
    items[j] = ti;
    const tk = keys[i];
    keys[i] = keys[j];
    keys[j] = tk;
  }

  private siftDown(i: number): void {
    const n = this.items.length;
    for (;;) {
      const l = 2 * i + 1;
      if (l >= n) return;
      const r = l + 1;
      const c = r < n && this.before(r, l) ? r : l;
      if (!this.before(c, i)) return;
      this.swap(c, i);
      i = c;
    }
  }
}

/** One heap per (district, class); optionally one per (district, shift, class). */
function buildHeaps(pool: SeatPool, byShift: boolean) {
  const D = pool.districts.length;
  const SH = pool.shifts.length;
  const district: BucketHeap[] = [];
  for (let i = 0; i < D * CLASSES; i++) district.push(new BucketHeap(pool, i % CLASSES));
  const shift: BucketHeap[] = [];
  if (byShift) for (let i = 0; i < D * SH * CLASSES; i++) shift.push(new BucketHeap(pool, i % CLASSES));
  for (let b = 0; b < pool.bucketCount; b++) {
    const d = pool.bucketDistrict[b];
    for (let c = 0; c < CLASSES; c++) {
      district[d * CLASSES + c].add(b);
      if (byShift) shift[(d * SH + pool.bucketShift[b]) * CLASSES + c].add(b);
    }
  }
  return { district, shift };
}

// ---------------------------------------------------------------- placement

class Placer {
  private scribeWaiting: number;

  constructor(
    private readonly pool: SeatPool,
    scribeDemand: number,
  ) {
    this.scribeWaiting = scribeDemand;
  }

  tiers(c: AllocCandidate): number[] {
    return c.needsScribe ? TIERS_SCRIBE : c.needsGroundFloor ? TIERS_GROUND : TIERS_NORMAL;
  }

  /** Tries each class tier in one scope (heaps[base + class]); returns a seat index or -1. */
  tryScope(heaps: BucketHeap[], base: number, tiers: number[], groundOnly: boolean): number {
    for (const cls of tiers) {
      // a ground-floor-only candidate may not take an S seat a waiting scribe candidate needs
      if (cls === S && groundOnly && this.pool.classTotal[S] <= this.scribeWaiting) continue;
      const b = heaps[base + cls].peek();
      if (b >= 0) return this.pool.take(b, cls);
    }
    return -1;
  }

  placed(c: AllocCandidate): void {
    if (c.needsScribe) this.scribeWaiting--;
  }
}

/** Known districts from the candidate's preference list, in order, without repeats. */
function preferredDistricts(c: AllocCandidate, pool: SeatPool): number[] {
  const out: number[] = [];
  for (const code of c.districtPrefs) {
    const d = pool.districtIndex.get(code);
    if (d !== undefined && !out.includes(d)) out.push(d);
  }
  return out;
}

function checkCapacity(candidates: readonly AllocCandidate[], seats: readonly AllocSeat[], what: string): void {
  if (seats.length < candidates.length) {
    throw new InsufficientCapacityError(`${what}: ${candidates.length} candidates but only ${seats.length} seats`);
  }
  let accessibleDemand = 0;
  let scribeDemand = 0;
  for (const c of candidates) {
    if (c.needsGroundFloor === true || c.needsScribe === true) accessibleDemand++;
    if (c.needsScribe === true) scribeDemand++;
  }
  let groundSeats = 0;
  let scribeSeats = 0;
  for (const s of seats) {
    if (s.groundFloor === true) groundSeats++;
    if (s.groundFloor === true && s.scribeOk === true) scribeSeats++;
  }
  if (accessibleDemand > groundSeats) {
    throw new InsufficientCapacityError(
      `${what}: ${accessibleDemand} candidates need a ground-floor seat but only ${groundSeats} exist`,
    );
  }
  if (scribeDemand > scribeSeats) {
    throw new InsufficientCapacityError(
      `${what}: ${scribeDemand} candidates need a scribe but only ${scribeSeats} ground-floor scribe seats exist`,
    );
  }
}

function noSeat(c: AllocCandidate): InsufficientCapacityError {
  return new InsufficientCapacityError(`No suitable seat left for candidate ${c.id}`);
}

function results(cands: Candidates, pool: SeatPool, seatOf: Int32Array, prefs: (k: number) => number[]) {
  const assignments: Assignment[] = new Array(cands.byId.length);
  const outsidePreference: string[] = [];
  for (let k = 0; k < cands.byId.length; k++) {
    const seat = pool.seats[seatOf[k]];
    const c = cands.byId[k];
    assignments[k] = { candidateId: c.id, seatId: seat.id };
    const d = pool.districtIndex.get(seat.district)!;
    if (!prefs(k).includes(d)) outsidePreference.push(c.id);
  }
  return { assignments, outsidePreference };
}

/**
 * Deterministic seat allocation (C3, C4, C6). The result depends only on the set of
 * candidates and seats, never on input order. Candidates with accessibility needs are
 * placed first, then everyone by application time. Each candidate tries their districts in
 * preference order, then every other district by code (reported in outsidePreference).
 * Inside a district the centre-shift with the most remaining suitable seats is chosen
 * (ties: centreId, shiftId), which spreads load across shifts, and its lowest seat number taken.
 * Throws InsufficientCapacityError, and returns nothing, if anyone cannot be seated.
 * Assignments and outsidePreference are sorted by candidate id.
 */
export function allocate(input: { candidates: AllocCandidate[]; seats: AllocSeat[] }): {
  assignments: Assignment[];
  outsidePreference: string[];
  inputHash: string;
  outputHash: string;
} {
  checkCapacity(input.candidates, input.seats, 'Allocation');
  const cands = prepareCandidates(input.candidates);
  const pool = new SeatPool(input.seats);
  const heaps = buildHeaps(pool, false).district;
  const placer = new Placer(pool, cands.scribeDemand);
  const D = pool.districts.length;
  const prefsOf: number[][] = new Array(cands.byId.length);
  const seatOf = new Int32Array(cands.byId.length);

  for (let i = 0; i < cands.order.length; i++) {
    const k = cands.order[i];
    const c = cands.byId[k];
    const tiers = placer.tiers(c);
    const groundOnly = c.needsGroundFloor && !c.needsScribe;
    const prefs = preferredDistricts(c, pool);
    prefsOf[k] = prefs;
    let seat = -1;
    for (let p = 0; p < prefs.length && seat < 0; p++) seat = placer.tryScope(heaps, prefs[p] * CLASSES, tiers, groundOnly);
    for (let d = 0; d < D && seat < 0; d++) {
      if (!prefs.includes(d)) seat = placer.tryScope(heaps, d * CLASSES, tiers, groundOnly);
    }
    if (seat < 0) throw noSeat(c);
    placer.placed(c);
    seatOf[k] = seat;
  }

  const { assignments, outsidePreference } = results(cands, pool, seatOf, (k) => prefsOf[k]);
  return {
    assignments,
    outsidePreference,
    inputHash: sha256OfStable({ candidates: cands.byId, seats: pool.seats }),
    outputHash: sha256OfStable(assignments),
  };
}

/**
 * Reallocation after a centre cancellation (C5, C7). Only `displaced` candidates move and
 * only `freeSeats` are used. Same candidate order and seat suitability as allocate; each
 * candidate tries: previous district + previous shift, previous district any shift, their
 * preferred districts in order (any shift), then every other district by code.
 * outsidePreference lists those who end up in a district they did not list.
 */
export function reallocate(input: {
  displaced: AllocCandidate[];
  freeSeats: AllocSeat[];
  previous: Record<string, { district: string; shiftId: string }>;
}): { assignments: Assignment[]; outsidePreference: string[]; outputHash: string } {
  checkCapacity(input.displaced, input.freeSeats, 'Reallocation');
  const cands = prepareCandidates(input.displaced);
  const pool = new SeatPool(input.freeSeats);
  const { district: heaps, shift: shiftHeaps } = buildHeaps(pool, true);
  const placer = new Placer(pool, cands.scribeDemand);
  const D = pool.districts.length;
  const SH = pool.shifts.length;
  const prefsOf: number[][] = new Array(cands.byId.length);
  const seatOf = new Int32Array(cands.byId.length);

  for (let i = 0; i < cands.order.length; i++) {
    const k = cands.order[i];
    const c = cands.byId[k];
    const tiers = placer.tiers(c);
    const groundOnly = c.needsGroundFloor && !c.needsScribe;
    const prefs = preferredDistricts(c, pool);
    prefsOf[k] = prefs;
    const prev = Object.prototype.hasOwnProperty.call(input.previous, c.id) ? input.previous[c.id] : undefined;
    const pd = prev ? pool.districtIndex.get(prev.district) : undefined;
    const ps = prev ? pool.shiftIndex.get(prev.shiftId) : undefined;
    let seat = -1;
    if (pd !== undefined && ps !== undefined) {
      seat = placer.tryScope(shiftHeaps, (pd * SH + ps) * CLASSES, tiers, groundOnly);
    }
    if (seat < 0 && pd !== undefined) seat = placer.tryScope(heaps, pd * CLASSES, tiers, groundOnly);
    for (let p = 0; p < prefs.length && seat < 0; p++) {
      if (prefs[p] !== pd) seat = placer.tryScope(heaps, prefs[p] * CLASSES, tiers, groundOnly);
    }
    for (let d = 0; d < D && seat < 0; d++) {
      if (d !== pd && !prefs.includes(d)) seat = placer.tryScope(heaps, d * CLASSES, tiers, groundOnly);
    }
    if (seat < 0) throw noSeat(c);
    placer.placed(c);
    seatOf[k] = seat;
  }

  const { assignments, outsidePreference } = results(cands, pool, seatOf, (k) => prefsOf[k]);
  return { assignments, outsidePreference, outputHash: sha256OfStable(assignments) };
}
