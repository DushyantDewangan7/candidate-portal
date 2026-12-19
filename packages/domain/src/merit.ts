const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Total merit order (C11): normalised desc, wrong answers asc, date of birth asc
 * (older first; YYYY-MM-DD compares as text), candidateId asc. Ranks are 1..n, never shared.
 */
export function rankMerit(
  rows: { candidateId: string; normalised: number; wrong: number; dob: string }[],
): { candidateId: string; rank: number }[] {
  for (const r of rows) {
    if (!Number.isFinite(r.normalised) || !Number.isFinite(r.wrong)) {
      throw new Error(`Candidate ${r.candidateId} has a non-numeric mark`);
    }
  }
  const sorted = [...rows].sort(
    (a, b) =>
      b.normalised - a.normalised || a.wrong - b.wrong || cmpStr(a.dob, b.dob) || cmpStr(a.candidateId, b.candidateId),
  );
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].candidateId === sorted[i - 1].candidateId) {
      throw new Error(`Candidate ${sorted[i].candidateId} appears twice in the merit list`);
    }
  }
  return sorted.map((r, i) => ({ candidateId: r.candidateId, rank: i + 1 }));
}

/**
 * Selection (C12): walk the merit list in rank order; each candidate gets their
 * highest-preferred department that still has a vacancy, otherwise null.
 * Departments missing from `vacancies` have none. Inputs are not mutated.
 */
export function selectCandidates(
  ranked: { candidateId: string; rank: number }[],
  prefs: Record<string, string[]>,
  vacancies: Record<string, number>,
): Record<string, string | null> {
  const left = new Map<string, number>();
  for (const [dept, n] of Object.entries(vacancies)) left.set(dept, n);
  const order = [...ranked].sort((a, b) => a.rank - b.rank || cmpStr(a.candidateId, b.candidateId));
  const out: [string, string | null][] = [];
  for (const { candidateId } of order) {
    const wanted = Object.prototype.hasOwnProperty.call(prefs, candidateId) ? prefs[candidateId] : [];
    let got: string | null = null;
    for (const dept of wanted) {
      const n = left.get(dept) ?? 0;
      if (n > 0) {
        left.set(dept, n - 1);
        got = dept;
        break;
      }
    }
    out.push([candidateId, got]);
  }
  return Object.fromEntries(out);
}
