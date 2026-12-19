import { describe, expect, it } from 'vitest';
import { scoreSheet, type AnswerKeyEntry } from '../src/index';

function key(...answers: (string | string[] | null)[]): AnswerKeyEntry[] {
  // null = dropped question
  return answers.map((a, i) => ({
    q: i + 1,
    correct: a === null ? [] : Array.isArray(a) ? a : [a],
    dropped: a === null,
  }));
}

describe('scoreSheet', () => {
  it('correct +4 wrong -1 blank 0', () => {
    const k = key('A', 'B', 'C', 'D', 'A');
    // q1 correct, q2 wrong (C), q3 blank, q4 correct, q5 wrong (B)
    const r = scoreSheet('AC-DB', k);
    expect(r).toEqual({ rawQ: 4 - 1 + 0 + 4 - 1, correct: 2, wrong: 2, blank: 1, dropped: 0 });
  });

  it('dropped gives +4 to everyone incl. blank', () => {
    const k = key(null, null, null, 'A');
    // q1 dropped + blank, q2 dropped + would-be-wrong, q3 dropped + multiple marks, q4 correct
    const r = scoreSheet('-B*A', k);
    expect(r).toEqual({ rawQ: 16, correct: 1, wrong: 0, blank: 0, dropped: 3 });
  });

  it('multi-answer accepts any listed', () => {
    const k = key(['A', 'D'], ['A', 'D'], ['A', 'D']);
    const r = scoreSheet('ADB', k);
    expect(r).toEqual({ rawQ: 4 + 4 - 1, correct: 2, wrong: 1, blank: 0, dropped: 0 });
  });

  it('multiple marks count as wrong', () => {
    const k = key('A', 'B');
    const r = scoreSheet('**', k);
    expect(r).toEqual({ rawQ: -2, correct: 0, wrong: 2, blank: 0, dropped: 0 });
  });

  it('key entries are matched by q, not by array position', () => {
    const k = key('A', 'B', 'C').reverse();
    expect(scoreSheet('ABC', k).correct).toBe(3);
  });

  it('throws when responses and key lengths differ', () => {
    expect(() => scoreSheet('AB', key('A'))).toThrow();
  });

  it('throws on an unknown response character', () => {
    expect(() => scoreSheet('E', key('A'))).toThrow();
  });
});
