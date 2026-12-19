import { assertResponses, keyByQuestion, questionScoreQ, type AnswerKeyEntry } from './scoring';

/**
 * Why a candidate's raw mark moved between two key versions: one row per question whose
 * key entry changed AND whose score for this candidate changed, sorted by q.
 * beforeQ / afterQ are that question's quarter-marks under the old and new key.
 */
export function explainKeyChange(
  responses: string,
  oldKey: AnswerKeyEntry[],
  newKey: AnswerKeyEntry[],
): { q: number; change: string; marked: string; beforeQ: number; afterQ: number }[] {
  assertResponses(responses);
  const before = keyByQuestion(oldKey, responses.length);
  const after = keyByQuestion(newKey, responses.length);
  const rows: { q: number; change: string; marked: string; beforeQ: number; afterQ: number }[] = [];
  for (let i = 0; i < responses.length; i++) {
    const o = before[i];
    const n = after[i];
    if (sameEntry(o, n)) continue;
    const marked = responses[i];
    const beforeQ = questionScoreQ(marked, o);
    const afterQ = questionScoreQ(marked, n);
    if (beforeQ === afterQ) continue;
    rows.push({ q: i + 1, change: describe(o, n), marked, beforeQ, afterQ });
  }
  return rows;
}

function options(e: AnswerKeyEntry): string[] {
  return [...new Set(e.correct)].sort();
}

function sameEntry(a: AnswerKeyEntry, b: AnswerKeyEntry): boolean {
  if (a.dropped !== b.dropped) return false;
  if (a.dropped) return true; // both dropped: the listed answers no longer matter
  const x = options(a);
  const y = options(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function describe(o: AnswerKeyEntry, n: AnswerKeyEntry): string {
  if (n.dropped) return 'Question dropped: everyone gets the mark';
  const now = options(n);
  if (o.dropped) return `Question reinstated with answer ${now.join(' or ')}`;
  const was = options(o);
  if (now.length > 1 && was.every((v) => now.includes(v))) {
    return `${now.join(' or ')} now ${now.length === 2 ? 'both' : 'all'} accepted`;
  }
  return `Answer changed from ${was.join(' or ')} to ${now.join(' or ')}`;
}
