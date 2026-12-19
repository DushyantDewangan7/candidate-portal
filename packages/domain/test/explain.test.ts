import { describe, expect, it } from 'vitest';
import { explainKeyChange, scoreSheet, type AnswerKeyEntry } from '../src/index';

const LETTERS = ['A', 'B', 'C', 'D'];
const Q = 150;

/*
 * UI fixture: a 150-question sheet.
 *   Old key: Q17 B, Q42 B, Q88 A, Q103 C, every other q -> LETTERS[q % 4].
 *   Candidate: blank on 9 questions, wrong on 18 (incl. Q17, Q42, Q88, Q60), correct on 123.
 *   Old raw = 123*4 - 18 = 474 quarter-marks = 118.50.
 *
 *   New key changes:
 *     Q17  B -> C            (candidate marked C)  -1 -> +4   (+5Q)
 *     Q42  dropped           (candidate marked A)  -1 -> +4   (+5Q)
 *     Q88  A -> A or D       (candidate marked D)  -1 -> +4   (+5Q)
 *     Q103 C -> B            (candidate marked C)  +4 -> -1   (-5Q)
 *   plus three changes that do not move this candidate's score (so they are not listed):
 *     Q5   B -> C            (candidate blank)      0 ->  0
 *     Q60  A -> B            (candidate marked C)  -1 -> -1
 *     Q130 C -> C or A       (candidate marked C)  +4 -> +4
 *   New raw = 474 + 10 = 484 = 121.00.
 */
const special: Record<number, string> = { 17: 'B', 42: 'B', 88: 'A', 103: 'C', 60: 'A' };
const marked: Record<number, string> = { 17: 'C', 42: 'A', 88: 'D', 103: 'C', 60: 'C' };
const blanks = [5, 15, 25, 35, 45, 55, 65, 75, 85];
const otherWrong = [2, 12, 22, 32, 52, 62, 72, 82, 92, 112, 122, 132, 142, 148];

const oldKey: AnswerKeyEntry[] = Array.from({ length: Q }, (_, i) => {
  const q = i + 1;
  return { q, correct: [special[q] ?? LETTERS[q % 4]], dropped: false };
});

const responses = oldKey
  .map(({ q, correct }) => {
    if (marked[q]) return marked[q];
    if (blanks.includes(q)) return '-';
    if (otherWrong.includes(q)) return LETTERS[(LETTERS.indexOf(correct[0]) + 1) % 4];
    return correct[0];
  })
  .join('');

const newKey: AnswerKeyEntry[] = oldKey.map((e) => {
  switch (e.q) {
    case 17:
      return { ...e, correct: ['C'] };
    case 42:
      return { ...e, dropped: true };
    case 88:
      return { ...e, correct: ['A', 'D'] };
    case 103:
      return { ...e, correct: ['B'] };
    case 5:
      return { ...e, correct: ['C'] };
    case 60:
      return { ...e, correct: ['B'] };
    case 130:
      return { ...e, correct: ['C', 'A'] };
    default:
      return e;
  }
});

describe('explainKeyChange', () => {
  it('fixture is what the UI shows under the old key: 123 / 18 / 9, raw 118.50', () => {
    expect(responses).toHaveLength(Q);
    expect(scoreSheet(responses, oldKey)).toEqual({ rawQ: 474, correct: 123, wrong: 18, blank: 9, dropped: 0 });
  });

  it('lists the four rows of the UI fixture with their quarter-mark deltas', () => {
    const rows = explainKeyChange(responses, oldKey, newKey);
    expect(rows).toEqual([
      { q: 17, change: 'Answer changed from B to C', marked: 'C', beforeQ: -1, afterQ: 4 },
      { q: 42, change: 'Question dropped: everyone gets the mark', marked: 'A', beforeQ: -1, afterQ: 4 },
      { q: 88, change: 'A or D now both accepted', marked: 'D', beforeQ: -1, afterQ: 4 },
      { q: 103, change: 'Answer changed from C to B', marked: 'C', beforeQ: 4, afterQ: -1 },
    ]);
    expect(rows.map((r) => r.afterQ - r.beforeQ)).toEqual([5, 5, 5, -5]);
  });

  it('total moves 118.50 -> 121.00 and the new counts are 124 / 16 / 9 / 1 dropped', () => {
    const rows = explainKeyChange(responses, oldKey, newKey);
    const delta = rows.reduce((s, r) => s + r.afterQ - r.beforeQ, 0);
    const before = scoreSheet(responses, oldKey);
    const after = scoreSheet(responses, newKey);
    expect(before.rawQ + delta).toBe(after.rawQ);
    expect(after).toEqual({ rawQ: 484, correct: 124, wrong: 16, blank: 9, dropped: 1 });
    expect(before.rawQ / 4).toBe(118.5);
    expect(after.rawQ / 4).toBe(121);
  });

  it('no key change -> no rows', () => {
    expect(explainKeyChange(responses, oldKey, oldKey)).toEqual([]);
  });

  it('reordering the correct options is not a change', () => {
    const a = oldKey.map((e) => (e.q === 88 ? { ...e, correct: ['A', 'D'] } : e));
    const b = oldKey.map((e) => (e.q === 88 ? { ...e, correct: ['D', 'A'] } : e));
    expect(explainKeyChange(responses, a, b)).toEqual([]);
  });

  it('throws when the keys do not cover the same questions as the sheet', () => {
    expect(() => explainKeyChange(responses, oldKey, newKey.slice(1))).toThrow();
  });
});
