import { describe, expect, it } from 'vitest';
import { rankMerit, selectCandidates } from '../src/index';

describe('rankMerit', () => {
  it('orders by normalised mark, highest first', () => {
    const r = rankMerit([
      { candidateId: 'A', normalised: 50.1, wrong: 0, dob: '2000-01-01' },
      { candidateId: 'B', normalised: 70.25, wrong: 9, dob: '2000-01-01' },
      { candidateId: 'C', normalised: 60, wrong: 0, dob: '2000-01-01' },
    ]);
    expect(r).toEqual([
      { candidateId: 'B', rank: 1 },
      { candidateId: 'C', rank: 2 },
      { candidateId: 'A', rank: 3 },
    ]);
  });

  it('tie on normalised -> fewer wrong wins', () => {
    const r = rankMerit([
      { candidateId: 'A', normalised: 61.5, wrong: 7, dob: '1990-01-01' },
      { candidateId: 'B', normalised: 61.5, wrong: 3, dob: '2005-01-01' },
    ]);
    expect(r.map((x) => x.candidateId)).toEqual(['B', 'A']);
  });

  it('tie again -> earlier dob wins', () => {
    const r = rankMerit([
      { candidateId: 'A', normalised: 61.5, wrong: 3, dob: '1999-06-02' },
      { candidateId: 'B', normalised: 61.5, wrong: 3, dob: '1999-06-01' },
    ]);
    expect(r.map((x) => x.candidateId)).toEqual(['B', 'A']);
  });

  it('tie again -> candidateId', () => {
    const r = rankMerit([
      { candidateId: 'APP-0002', normalised: 61.5, wrong: 3, dob: '1999-06-01' },
      { candidateId: 'APP-0001', normalised: 61.5, wrong: 3, dob: '1999-06-01' },
    ]);
    expect(r).toEqual([
      { candidateId: 'APP-0001', rank: 1 },
      { candidateId: 'APP-0002', rank: 2 },
    ]);
  });

  it('gives distinct ranks 1..n and does not depend on input order', () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      candidateId: `C${String(i).padStart(3, '0')}`,
      normalised: (i % 5) * 10,
      wrong: i % 3,
      dob: `199${i % 2}-01-0${(i % 7) + 1}`,
    }));
    const a = rankMerit(rows);
    const b = rankMerit([...rows].reverse());
    expect(b).toEqual(a);
    expect(a.map((x) => x.rank)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});

describe('selectCandidates', () => {
  it('selection respects preference and vacancy', () => {
    const ranked = [
      { candidateId: 'A', rank: 1 },
      { candidateId: 'B', rank: 2 },
      { candidateId: 'C', rank: 3 },
      { candidateId: 'D', rank: 4 },
      { candidateId: 'E', rank: 5 },
    ];
    const prefs = {
      A: ['REV', 'PWD'],
      B: ['REV', 'EDU'],
      C: ['REV', 'PWD'],
      D: ['REV'],
      E: ['EDU', 'REV'],
    };
    const vacancies = { REV: 1, PWD: 1, EDU: 1 };
    expect(selectCandidates(ranked, prefs, vacancies)).toEqual({
      A: 'REV', // first choice
      B: 'EDU', // REV full -> second choice
      C: 'PWD', // REV full -> second choice
      D: null, // only REV, full
      E: null, // EDU and REV both full
    });
    // inputs are not mutated
    expect(vacancies).toEqual({ REV: 1, PWD: 1, EDU: 1 });
  });

  it('walks in rank order even when the input is not sorted', () => {
    const ranked = [
      { candidateId: 'LOW', rank: 2 },
      { candidateId: 'HIGH', rank: 1 },
    ];
    const r = selectCandidates(ranked, { LOW: ['X'], HIGH: ['X'] }, { X: 1 });
    expect(r).toEqual({ HIGH: 'X', LOW: null });
  });

  it('candidate with no preferences or unknown departments gets null', () => {
    const r = selectCandidates(
      [
        { candidateId: 'A', rank: 1 },
        { candidateId: 'B', rank: 2 },
      ],
      { B: ['NOPE'] },
      { X: 5 },
    );
    expect(r).toEqual({ A: null, B: null });
  });
});
