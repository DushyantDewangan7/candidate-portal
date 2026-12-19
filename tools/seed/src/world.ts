import { createHash } from 'node:crypto';
import { departments, districts } from '@ph/contracts';
import { mulberry32 } from '@ph/platform';

/**
 * The demo exam world, generated deterministically from a seed so the seed tool, the scenario
 * runner and the hub simulator all agree on it without sharing a database.
 */

export const SHIFTS = ['S1', 'S2', 'S3'] as const;
export const QUESTIONS = 150;
const OPTIONS = ['A', 'B', 'C', 'D'];

function seedOf(...parts: Array<string | number>): number {
  return createHash('sha256').update(parts.join('|')).digest().readUInt32LE(0);
}

/** The "true" answers of each shift's paper. Candidates' answers are drawn against these. */
export function trueAnswers(shiftId: string, seed = 42): string[] {
  const rng = mulberry32(seedOf('paper', shiftId, seed));
  return Array.from({ length: QUESTIONS }, () => OPTIONS[Math.floor(rng() * 4)]);
}

export interface KeyEntry {
  q: number;
  correct: string[];
  dropped: boolean;
}

/**
 * Provisional key: what the experts first publish. For shift S2 it carries the four mistakes the
 * objections will catch (scenario 10): Q17 says B (should be C), Q42 is a flawed question (will be
 * dropped), Q88 accepts only A (A and D are both right), Q103 says C (should be B).
 */
export function provisionalKey(shiftId: string, seed = 42): KeyEntry[] {
  const t = trueAnswers(shiftId, seed);
  const entries = t.map((a, i) => ({ q: i + 1, correct: [a], dropped: false }));
  if (shiftId === 'S2') {
    entries[16] = { q: 17, correct: ['B'], dropped: false };
    entries[41] = { q: 42, correct: ['B'], dropped: false };
    entries[87] = { q: 88, correct: ['A'], dropped: false };
    entries[102] = { q: 103, correct: ['C'], dropped: false };
  }
  return entries;
}

/** Final key after objections: 3 answers changed and 1 question dropped in S2. */
export function finalKey(shiftId: string, seed = 42): KeyEntry[] {
  const entries = provisionalKey(shiftId, seed).map((e) => ({ ...e, correct: [...e.correct] }));
  if (shiftId === 'S2') {
    entries[16] = { q: 17, correct: ['C'], dropped: false };
    entries[41] = { q: 42, correct: ['B'], dropped: true };
    entries[87] = { q: 88, correct: ['A', 'D'], dropped: false };
    entries[102] = { q: 103, correct: ['B'], dropped: false };
  }
  return entries;
}

/** The answers the paper really has (for drawing responses): S2 fixed as in the final key. */
function answerTruth(shiftId: string, seed: number): string[] {
  const t = trueAnswers(shiftId, seed);
  if (shiftId === 'S2') {
    t[16] = 'C';
    t[87] = 'D';
    t[102] = 'B';
  }
  return t;
}

/**
 * A candidate's marks on the sheet: each candidate has an ability; they leave some blank,
 * occasionally mark two bubbles ('*'), and otherwise answer right with probability = ability.
 */
export function candidateResponses(candidateId: string, shiftId: string, seed = 42): string {
  const rng = mulberry32(seedOf('responses', candidateId, shiftId, seed));
  const ability = 0.25 + rng() * 0.7;
  const truth = answerTruth(shiftId, seed);
  let s = '';
  for (let i = 0; i < QUESTIONS; i++) {
    const r = rng();
    if (r < 0.06) s += '-';
    else if (r < 0.065) s += '*';
    else if (rng() < ability) s += truth[i];
    else s += OPTIONS.filter((o) => o !== truth[i])[Math.floor(rng() * 3)];
  }
  return s;
}

export interface CentreSpec {
  id: string;
  name: string;
  district: string;
  address: string;
  seatsPerShift: number;
  groundFloorSeats: number;
  scribeSeats: number;
  roomSize: number;
}

/**
 * Two centres per district. Capacity is sized from the number of candidates so the demo has
 * ~35% spare seats (cancellations need somewhere to go). DT17's first centre (CEN_DT17_1) is the large one
 * that scenario 3 cancels.
 */
export function centres(candidateCount: number, seed = 42): CentreSpec[] {
  const rng = mulberry32(seedOf('centres', seed));
  const perCentreShift = Math.max(20, Math.ceil((candidateCount * 1.35) / (districts.length * 2 * SHIFTS.length)));
  const out: CentreSpec[] = [];
  for (const d of districts) {
    for (const n of [1, 2]) {
      const big = d.code === 'DT17' && n === 1;
      const seats = big ? perCentreShift * 3 : Math.round(perCentreShift * (0.7 + rng() * 0.6));
      out.push({
        id: `CEN_${d.code}_${n}`,
        name: `${n === 1 ? 'Government PU College' : 'Government High School'}, ${d.name}`,
        district: d.code,
        address: `${n === 1 ? 'Station Road' : 'Temple Street'}, ${d.name} ${560000 + Number(d.code.slice(2)) * 10 + n}`,
        seatsPerShift: seats,
        groundFloorSeats: Math.max(4, Math.round(seats * 0.12)),
        scribeSeats: Math.max(2, Math.round(seats * 0.03)),
        roomSize: 24,
      });
    }
  }
  return out;
}

/** Vacancies per department: about 1 post per 280 applicants (3,200 posts for 9 lakh), at least 1. */
export function vacancies(candidateCount: number): Record<string, number> {
  const total = Math.max(departments.length, Math.round(candidateCount / 280));
  const out: Record<string, number> = {};
  departments.forEach((d, i) => {
    out[d.id] = Math.floor(total / departments.length) + (i < total % departments.length ? 1 : 0);
  });
  return out;
}
