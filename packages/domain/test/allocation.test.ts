import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  allocate,
  reallocate,
  InsufficientCapacityError,
  sha256Hex,
  stableStringify,
  type AllocCandidate,
  type AllocSeat,
  type Assignment,
} from '../src/index';

// ---------- helpers (test data only; the domain itself never uses randomness) ----------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  const rnd = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const T0 = Date.UTC(2026, 0, 5, 4, 30, 0);
const at = (minute: number) => new Date(T0 + minute * 60_000).toISOString();

function seats(
  district: string,
  centreId: string,
  shiftId: string,
  count: number,
  opts: { groundFloor?: number[]; scribe?: number[] } = {},
): AllocSeat[] {
  return Array.from({ length: count }, (_, i) => {
    const seatNo = i + 1;
    const scribeOk = opts.scribe?.includes(seatNo) ?? false;
    return {
      id: `${centreId}-${shiftId}-${String(seatNo).padStart(3, '0')}`,
      centreId,
      district,
      shiftId,
      seatNo,
      groundFloor: scribeOk || (opts.groundFloor?.includes(seatNo) ?? false),
      scribeOk,
    };
  });
}

function cand(
  id: string,
  minute: number,
  districtPrefs: string[],
  flags: { gf?: boolean; scribe?: boolean } = {},
): AllocCandidate {
  return {
    id,
    submittedAt: at(minute),
    districtPrefs,
    needsGroundFloor: flags.gf ?? false,
    needsScribe: flags.scribe ?? false,
  };
}

function seatMap(all: AllocSeat[]): Map<string, AllocSeat> {
  return new Map(all.map((s) => [s.id, s]));
}

function expectValid(candidates: AllocCandidate[], allSeats: AllocSeat[], assignments: Assignment[]) {
  const byId = seatMap(allSeats);
  expect(assignments).toHaveLength(candidates.length);
  expect(new Set(assignments.map((a) => a.candidateId))).toEqual(new Set(candidates.map((c) => c.id)));
  expect(new Set(assignments.map((a) => a.seatId)).size).toBe(assignments.length);
  const cById = new Map(candidates.map((c) => [c.id, c]));
  for (const a of assignments) {
    const s = byId.get(a.seatId);
    expect(s, `seat ${a.seatId} exists`).toBeDefined();
    const c = cById.get(a.candidateId)!;
    if (c.needsGroundFloor || c.needsScribe) expect(s!.groundFloor, `${c.id} on ground floor`).toBe(true);
    if (c.needsScribe) expect(s!.scribeOk, `${c.id} scribe seat`).toBe(true);
  }
}

// Two districts, 2 centres each, 2 shifts, 10 seats per centre-shift = 80 seats.
function smallFixture() {
  const allSeats: AllocSeat[] = [];
  for (const [d, centres] of [
    ['D01', ['C01', 'C02']],
    ['D02', ['C03', 'C04']],
  ] as const) {
    for (const c of centres) {
      for (const sh of ['SH1', 'SH2']) allSeats.push(...seats(d, c, sh, 10, { groundFloor: [1, 2], scribe: [1] }));
    }
  }
  const rnd = mulberry32(7);
  const candidates: AllocCandidate[] = Array.from({ length: 76 }, (_, i) => {
    const first = rnd() < 0.7 ? 'D01' : 'D02';
    return cand(`APP${String(i).padStart(4, '0')}`, Math.floor(rnd() * 30), [first, first === 'D01' ? 'D02' : 'D01'], {
      gf: i % 19 === 3,
      scribe: i % 31 === 5,
    });
  });
  return { allSeats, candidates };
}

// ---------- tests ----------

describe('allocate', () => {
  it('no seat over capacity', () => {
    const { allSeats, candidates } = smallFixture();
    const r = allocate({ candidates, seats: allSeats });
    const used = r.assignments.map((a) => a.seatId);
    expect(new Set(used).size).toBe(used.length);
    const cap = new Map<string, number>();
    for (const s of allSeats) cap.set(`${s.centreId}/${s.shiftId}`, (cap.get(`${s.centreId}/${s.shiftId}`) ?? 0) + 1);
    const byId = seatMap(allSeats);
    const load = new Map<string, number>();
    for (const a of r.assignments) {
      const s = byId.get(a.seatId)!;
      const k = `${s.centreId}/${s.shiftId}`;
      load.set(k, (load.get(k) ?? 0) + 1);
    }
    for (const [k, n] of load) expect(n).toBeLessThanOrEqual(cap.get(k)!);
  });

  it('every candidate gets exactly one seat', () => {
    const { allSeats, candidates } = smallFixture();
    const r = allocate({ candidates, seats: allSeats });
    expectValid(candidates, allSeats, r.assignments);
    expect(r.assignments.map((a) => a.candidateId)).toEqual(candidates.map((c) => c.id).sort());
  });

  it('accessibility candidates all on ground floor even when they applied last', () => {
    // D01 has 10 seats, only 2 on the ground floor (one scribe-capable). D02 has 10 upper-floor seats.
    const allSeats = [
      ...seats('D01', 'C01', 'SH1', 10, { groundFloor: [9], scribe: [10] }),
      ...seats('D02', 'C02', 'SH1', 10),
    ];
    // Ten early applicants all want D01; the two accessibility applicants applied last, also D01.
    const early = Array.from({ length: 10 }, (_, i) => cand(`E${i}`, i, ['D01', 'D02']));
    const late = [cand('Z-GF', 100, ['D01'], { gf: true }), cand('Z-SCRIBE', 101, ['D01'], { scribe: true })];
    const candidates = [...early, ...late];
    const r = allocate({ candidates, seats: allSeats });
    expectValid(candidates, allSeats, r.assignments);
    const seat = (id: string) => seatMap(allSeats).get(r.assignments.find((a) => a.candidateId === id)!.seatId)!;
    expect(seat('Z-GF')).toMatchObject({ district: 'D01', groundFloor: true, scribeOk: false });
    expect(seat('Z-SCRIBE')).toMatchObject({ district: 'D01', groundFloor: true, scribeOk: true });
    // The 8 earliest normal applicants keep D01; the last two move to their second preference.
    expect(early.filter((c) => seat(c.id).district === 'D01').map((c) => c.id)).toEqual([
      'E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7',
    ]);
    expect(r.outsidePreference).toEqual([]);
  });

  it('a ground-floor-only candidate does not take the scribe seat a later scribe candidate needs', () => {
    // D01: one scribe seat only. D02: one plain ground-floor seat. Ground-floor candidate prefers D01.
    const allSeats = [...seats('D01', 'C01', 'SH1', 1, { scribe: [1] }), ...seats('D02', 'C02', 'SH1', 1, { groundFloor: [1] })];
    const candidates = [cand('GF', 0, ['D01'], { gf: true }), cand('SC', 5, ['D02'], { scribe: true })];
    const r = allocate({ candidates, seats: allSeats });
    expect(r.assignments).toEqual([
      { candidateId: 'GF', seatId: 'C02-SH1-001' },
      { candidateId: 'SC', seatId: 'C01-SH1-001' },
    ]);
    expect(r.outsidePreference).toEqual(['GF', 'SC']);
  });

  it('balances shifts: picks the centre-shift with the most remaining seats, lowest seat number first', () => {
    const allSeats = [
      ...seats('D01', 'C01', 'SH1', 3),
      ...seats('D01', 'C01', 'SH2', 3),
      ...seats('D01', 'C02', 'SH1', 4),
    ];
    const candidates = [0, 1, 2, 3].map((i) => cand(`A${i}`, i, ['D01']));
    const r = allocate({ candidates, seats: allSeats });
    // A0 -> C02/SH1 (4 left). Then C01/SH1, C01/SH2, C02/SH1 all have 3: tie -> centre asc, shift asc.
    expect(r.assignments).toEqual([
      { candidateId: 'A0', seatId: 'C02-SH1-001' },
      { candidateId: 'A1', seatId: 'C01-SH1-001' },
      { candidateId: 'A2', seatId: 'C01-SH2-001' },
      { candidateId: 'A3', seatId: 'C02-SH1-002' },
    ]);
  });

  it('falls back to other districts by code and flags outside preference', () => {
    const allSeats = [...seats('D03', 'C03', 'SH1', 1), ...seats('D02', 'C02', 'SH1', 1), ...seats('D01', 'C01', 'SH1', 1)];
    const candidates = [cand('A', 0, ['D01']), cand('B', 1, ['D01']), cand('C', 2, ['D09'])];
    const r = allocate({ candidates, seats: allSeats });
    expect(r.assignments).toEqual([
      { candidateId: 'A', seatId: 'C01-SH1-001' },
      { candidateId: 'B', seatId: 'C02-SH1-001' },
      { candidateId: 'C', seatId: 'C03-SH1-001' },
    ]);
    expect(r.outsidePreference).toEqual(['B', 'C']);
  });

  it('same input in shuffled order gives same outputHash', () => {
    const { allSeats, candidates } = smallFixture();
    const a = allocate({ candidates, seats: allSeats });
    const b = allocate({ candidates: shuffled(candidates, 1), seats: shuffled(allSeats, 2) });
    const c = allocate({ candidates: [...candidates].reverse(), seats: [...allSeats].reverse() });
    expect(b.outputHash).toBe(a.outputHash);
    expect(c.outputHash).toBe(a.outputHash);
    expect(b.inputHash).toBe(a.inputHash);
    expect(b.assignments).toEqual(a.assignments);
    expect(b.outsidePreference).toEqual(a.outsidePreference);
  });

  it('inputHash and outputHash are sha256 of the sorted stable JSON', () => {
    const { allSeats, candidates } = smallFixture();
    const r = allocate({ candidates, seats: allSeats });
    const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    expect(r.inputHash).toBe(sha256Hex(stableStringify({ candidates: byId(candidates), seats: byId(allSeats) })));
    expect(r.outputHash).toBe(sha256Hex(stableStringify(r.assignments)));
    expect(r.outputHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('insufficient capacity throws before assigning', () => {
    const allSeats = seats('D01', 'C01', 'SH1', 3, { groundFloor: [1], scribe: [] });
    const snapshot = structuredClone(allSeats);
    const four = [0, 1, 2, 3].map((i) => cand(`A${i}`, i, ['D01']));
    expect(() => allocate({ candidates: four, seats: allSeats })).toThrow(InsufficientCapacityError);
    // enough seats in total, but two ground-floor candidates and one ground-floor seat
    const twoGf = [cand('A', 0, ['D01'], { gf: true }), cand('B', 1, ['D01'], { gf: true })];
    expect(() => allocate({ candidates: twoGf, seats: allSeats })).toThrow(InsufficientCapacityError);
    // a scribe candidate and no scribe seat
    expect(() => allocate({ candidates: [cand('S', 0, ['D01'], { scribe: true })], seats: allSeats })).toThrow(
      InsufficientCapacityError,
    );
    expect(allSeats).toEqual(snapshot);
  });

  it('rejects duplicate ids', () => {
    const allSeats = seats('D01', 'C01', 'SH1', 3);
    expect(() => allocate({ candidates: [cand('A', 0, []), cand('A', 1, [])], seats: allSeats })).toThrow(/duplicate/i);
    expect(() => allocate({ candidates: [cand('A', 0, [])], seats: [...allSeats, allSeats[0]] })).toThrow(/duplicate/i);
  });

  it('random candidates and seats: capacity, uniqueness, determinism hold', () => {
    const scenario = fc.record({
      districts: fc.integer({ min: 1, max: 4 }),
      centresPerDistrict: fc.integer({ min: 1, max: 3 }),
      shifts: fc.integer({ min: 1, max: 3 }),
      buckets: fc.array(fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 6 }), { minLength: 36, maxLength: 36 }),
      people: fc.array(
        fc.record({
          prefs: fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 3 }),
          minute: fc.integer({ min: 0, max: 6 }),
          need: fc.integer({ min: 0, max: 9 }),
          idNo: fc.integer({ min: 0, max: 1_000_000 }),
        }),
        { maxLength: 90 },
      ),
      seed: fc.integer(),
    });
    fc.assert(
      fc.property(scenario, (sc) => {
        // seats: kind 0 = scribe+ground, 1-2 = ground, 3 = scribeOk but upstairs, else upper floor
        const allSeats: AllocSeat[] = [];
        let b = 0;
        for (let d = 0; d < sc.districts; d++) {
          for (let c = 0; c < sc.centresPerDistrict; c++) {
            for (let s = 0; s < sc.shifts; s++) {
              sc.buckets[b++].forEach((kind, i) => {
                const centreId = `C${d}${c}`;
                allSeats.push({
                  id: `${centreId}-S${s}-${i}`,
                  centreId,
                  district: `D${d}`,
                  shiftId: `S${s}`,
                  seatNo: 10 - i, // seat numbers not in id order
                  groundFloor: kind <= 2,
                  scribeOk: kind === 0 || kind === 3,
                });
              });
            }
          }
        }
        let scribeCap = allSeats.filter((s) => s.groundFloor && s.scribeOk).length;
        let groundCap = allSeats.filter((s) => s.groundFloor).length;
        const seen = new Set<number>();
        const candidates: AllocCandidate[] = [];
        for (const p of sc.people) {
          if (candidates.length >= allSeats.length || seen.has(p.idNo)) continue;
          seen.add(p.idNo);
          // need 0 = scribe only, 1 = scribe + ground floor, 2 = ground floor only, else none;
          // then trimmed so demand never exceeds accessible capacity
          let scribe = p.need <= 1;
          let gf = p.need === 1 || p.need === 2;
          if (scribe && (scribeCap === 0 || groundCap === 0)) scribe = false;
          if ((gf || scribe) && groundCap === 0) gf = scribe = false;
          if (scribe) scribeCap--;
          if (gf || scribe) groundCap--;
          candidates.push({
            id: `P${p.idNo}`,
            submittedAt: at(p.minute),
            districtPrefs: p.prefs.map((k) => `D${k}`),
            needsGroundFloor: gf,
            needsScribe: scribe,
          });
        }
        const r = allocate({ candidates, seats: allSeats });
        expectValid(candidates, allSeats, r.assignments);
        const sm = seatMap(allSeats);
        const cm = new Map(candidates.map((c) => [c.id, c]));
        const outside = r.assignments
          .filter((a) => !cm.get(a.candidateId)!.districtPrefs.includes(sm.get(a.seatId)!.district))
          .map((a) => a.candidateId);
        expect(r.outsidePreference).toEqual(outside);
        const again = allocate({ candidates: shuffled(candidates, sc.seed), seats: shuffled(allSeats, sc.seed + 1) });
        expect(again.outputHash).toBe(r.outputHash);
        expect(again.inputHash).toBe(r.inputHash);
        expect(again.assignments).toEqual(r.assignments);
      }),
      { numRuns: 200 },
    );
  });

  it.skipIf(!process.env.FULL_SCALE)(
    'full scale: 900,000 candidates over 450 centres in under 20 s',
    () => {
      const DISTRICTS = 30;
      const CENTRES_PER_DISTRICT = 15;
      const SHIFTS = 3;
      const SEATS_PER = 700; // 450 x 3 x 700 = 945,000 seats
      const allSeats: AllocSeat[] = [];
      for (let d = 0; d < DISTRICTS; d++) {
        const district = `D${String(d + 1).padStart(2, '0')}`;
        for (let c = 0; c < CENTRES_PER_DISTRICT; c++) {
          const centreId = `CEN${String(d * CENTRES_PER_DISTRICT + c + 1).padStart(3, '0')}`;
          for (let s = 1; s <= SHIFTS; s++) {
            for (let n = 1; n <= SEATS_PER; n++) {
              allSeats.push({
                id: `${centreId}-SH${s}-${n}`,
                centreId,
                district,
                shiftId: `SH${s}`,
                seatNo: n,
                groundFloor: n <= 35, // 5%
                scribeOk: n <= 7,
              });
            }
          }
        }
      }
      const rnd = mulberry32(2026);
      const candidates: AllocCandidate[] = new Array(900_000);
      for (let i = 0; i < 900_000; i++) {
        const prefs: string[] = [];
        while (prefs.length < 3) {
          const d = `D${String(1 + Math.floor(rnd() * DISTRICTS)).padStart(2, '0')}`;
          if (!prefs.includes(d)) prefs.push(d);
        }
        const accessible = i % 667 === 0; // ~0.15%
        candidates[i] = {
          id: `APP${String(i).padStart(7, '0')}`,
          submittedAt: new Date(T0 + i * 1000).toISOString(),
          districtPrefs: prefs,
          needsGroundFloor: accessible,
          needsScribe: accessible && i % 1334 === 0,
        };
      }
      const t = performance.now();
      const r = allocate({ candidates, seats: allSeats });
      const ms = performance.now() - t;
      console.log(
        `full-scale allocate: ${candidates.length} candidates, ${allSeats.length} seats in ${(ms / 1000).toFixed(2)} s; ` +
          `outside preference ${r.outsidePreference.length}`,
      );
      expect(r.assignments).toHaveLength(900_000);
      expect(new Set(r.assignments.map((a) => a.seatId)).size).toBe(900_000);
      const seatById = seatMap(allSeats);
      for (let i = 0; i < candidates.length; i += 667) {
        // assignments are sorted by candidate id, which here is index order
        const s = seatById.get(r.assignments[i].seatId)!;
        expect(r.assignments[i].candidateId).toBe(candidates[i].id);
        expect(s.groundFloor).toBe(true);
        if (candidates[i].needsScribe) expect(s.scribeOk).toBe(true);
      }
      expect(ms).toBeLessThan(20_000);
    },
    180_000,
  );
});

describe('reallocate', () => {
  it('follows C7: same district + same shift, then same district any shift, then preferences, then fallback', () => {
    // C01 (D01) is cancelled; these are the free seats elsewhere.
    const freeSeats = [
      ...seats('D01', 'C02', 'SH1', 1),
      ...seats('D01', 'C02', 'SH2', 2),
      ...seats('D02', 'C03', 'SH1', 5),
    ];
    const displaced = [
      cand('a', 0, ['D01', 'D02']),
      cand('b', 1, ['D01', 'D02']),
      cand('c', 2, ['D01', 'D02']),
      cand('d', 3, ['D02']),
      cand('e', 4, ['D03']),
    ];
    const previous = {
      a: { district: 'D01', shiftId: 'SH1' },
      b: { district: 'D01', shiftId: 'SH1' },
      c: { district: 'D01', shiftId: 'SH2' },
      d: { district: 'D01', shiftId: 'SH1' },
      e: { district: 'D01', shiftId: 'SH1' },
    };
    const r = reallocate({ displaced, freeSeats, previous });
    expect(r.assignments).toEqual([
      { candidateId: 'a', seatId: 'C02-SH1-001' }, // same district, same shift
      { candidateId: 'b', seatId: 'C02-SH2-001' }, // same shift full -> same district other shift
      { candidateId: 'c', seatId: 'C02-SH2-002' }, // same district, same shift
      { candidateId: 'd', seatId: 'C03-SH1-001' }, // D01 full -> next preference D02
      { candidateId: 'e', seatId: 'C03-SH1-002' }, // D01 full, D03 has nothing -> fallback by code
    ]);
    expect(r.outsidePreference).toEqual(['e']);
    expect(r.outputHash).toBe(sha256Hex(stableStringify(r.assignments)));
  });

  it('reallocate moves only displaced candidates and keeps same shift when possible', () => {
    const allSeats: AllocSeat[] = [];
    for (const [d, centres] of [
      ['D01', ['C01', 'C02', 'C03']],
      ['D02', ['C04']],
    ] as const) {
      for (const c of centres) for (const sh of ['SH1', 'SH2']) allSeats.push(...seats(d, c, sh, 16, { groundFloor: [1, 2], scribe: [1] }));
    }
    const rnd = mulberry32(11);
    const candidates = Array.from({ length: 50 }, (_, i) =>
      cand(`R${String(i).padStart(3, '0')}`, Math.floor(rnd() * 20), rnd() < 0.8 ? ['D01', 'D02'] : ['D02', 'D01'], {
        gf: i === 7,
        scribe: i === 13,
      }),
    );
    const first = allocate({ candidates, seats: allSeats });
    const sm = seatMap(allSeats);
    const cancelled = 'C02';
    const displacedIds = new Set(first.assignments.filter((a) => sm.get(a.seatId)!.centreId === cancelled).map((a) => a.candidateId));
    expect(displacedIds.size).toBeGreaterThan(0);
    const used = new Set(first.assignments.map((a) => a.seatId));
    const freeSeats = allSeats.filter((s) => !used.has(s.id) && s.centreId !== cancelled);
    const previous: Record<string, { district: string; shiftId: string }> = {};
    for (const a of first.assignments) {
      if (!displacedIds.has(a.candidateId)) continue;
      const s = sm.get(a.seatId)!;
      previous[a.candidateId] = { district: s.district, shiftId: s.shiftId };
    }
    const displaced = candidates.filter((c) => displacedIds.has(c.id));
    const r = reallocate({ displaced, freeSeats: shuffled(freeSeats, 3), previous });

    // only displaced candidates get new seats, and only from free seats
    expect(new Set(r.assignments.map((a) => a.candidateId))).toEqual(displacedIds);
    const free = new Set(freeSeats.map((s) => s.id));
    for (const a of r.assignments) expect(free.has(a.seatId)).toBe(true);

    // merged plan is still valid: everyone exactly once, no seat twice, nobody in the cancelled centre
    const merged = [...first.assignments.filter((a) => !displacedIds.has(a.candidateId)), ...r.assignments];
    expectValid(candidates, allSeats, merged);
    for (const a of merged) expect(sm.get(a.seatId)!.centreId).not.toBe(cancelled);

    // there is room in D01 in each shift, so everyone keeps district and shift
    for (const a of r.assignments) {
      const s = sm.get(a.seatId)!;
      expect({ district: s.district, shiftId: s.shiftId }).toEqual(previous[a.candidateId]);
    }

    // deterministic regardless of input order
    const again = reallocate({ displaced: [...displaced].reverse(), freeSeats: shuffled(freeSeats, 9), previous });
    expect(again.outputHash).toBe(r.outputHash);
  });

  it('accessibility displaced candidates go first and onto ground-floor seats', () => {
    const freeSeats = [...seats('D01', 'C02', 'SH1', 2, { groundFloor: [2] }), ...seats('D01', 'C03', 'SH1', 1)];
    const displaced = [cand('early', 0, ['D01']), cand('late-gf', 50, ['D01'], { gf: true }), cand('mid', 10, ['D01'])];
    const previous = Object.fromEntries(displaced.map((c) => [c.id, { district: 'D01', shiftId: 'SH1' }]));
    const r = reallocate({ displaced, freeSeats, previous });
    expect(r.assignments).toEqual([
      { candidateId: 'early', seatId: 'C02-SH1-001' },
      { candidateId: 'late-gf', seatId: 'C02-SH1-002' },
      { candidateId: 'mid', seatId: 'C03-SH1-001' },
    ]);
  });

  it('throws InsufficientCapacityError when free seats are fewer than displaced', () => {
    expect(() =>
      reallocate({
        displaced: [cand('a', 0, ['D01']), cand('b', 1, ['D01'])],
        freeSeats: seats('D01', 'C02', 'SH1', 1),
        previous: {},
      }),
    ).toThrow(InsufficientCapacityError);
  });
});
