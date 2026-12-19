/** One question of an answer key. `correct` may list several accepted options. */
export interface AnswerKeyEntry {
  q: number;
  correct: string[];
  dropped: boolean;
}

/** Quarter-marks: correct +4, wrong -1, blank 0, dropped +4 for everyone. */
const CORRECT_Q = 4;
const WRONG_Q = -1;
const BLANK_Q = 0;
const DROPPED_Q = 4;

const MARKS = new Set(['A', 'B', 'C', 'D', '-', '*']);

/** Per-question score in quarter-marks for one response character. Internal helper. */
export function questionScoreQ(mark: string, entry: AnswerKeyEntry): number {
  if (entry.dropped) return DROPPED_Q;
  if (mark === '-') return BLANK_Q;
  if (mark === '*') return WRONG_Q;
  return entry.correct.includes(mark) ? CORRECT_Q : WRONG_Q;
}

/** Key entries indexed by question number: result[i] is the entry for q = i + 1. Internal helper. */
export function keyByQuestion(key: readonly AnswerKeyEntry[], questions: number): AnswerKeyEntry[] {
  if (key.length !== questions) {
    throw new Error(`Answer key has ${key.length} questions but the sheet has ${questions}`);
  }
  const out: AnswerKeyEntry[] = new Array(questions);
  for (const e of key) {
    if (!Number.isInteger(e.q) || e.q < 1 || e.q > questions) {
      throw new Error(`Answer key question number ${e.q} is outside 1..${questions}`);
    }
    if (out[e.q - 1] !== undefined) throw new Error(`Answer key lists question ${e.q} twice`);
    out[e.q - 1] = e;
  }
  return out;
}

/** Validates a response string; throws on anything other than A-D, '-' or '*'. Internal helper. */
export function assertResponses(responses: string): void {
  for (let i = 0; i < responses.length; i++) {
    if (!MARKS.has(responses[i])) {
      throw new Error(`Response for question ${i + 1} is ${JSON.stringify(responses[i])}; expected A-D, '-' or '*'`);
    }
  }
}

/**
 * Scores one OMR sheet. `responses` has one character per question (index 0 = q1):
 * 'A'..'D' marked, '-' blank, '*' multiple marks (counts as wrong).
 * Dropped questions give +4 to everyone and are counted only in `dropped`.
 */
export function scoreSheet(
  responses: string,
  key: AnswerKeyEntry[],
): { rawQ: number; correct: number; wrong: number; blank: number; dropped: number } {
  assertResponses(responses);
  const entries = keyByQuestion(key, responses.length);
  let rawQ = 0;
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  let dropped = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const mark = responses[i];
    const q = questionScoreQ(mark, e);
    rawQ += q;
    if (e.dropped) dropped++;
    else if (mark === '-') blank++;
    else if (q === CORRECT_Q) correct++;
    else wrong++;
  }
  return { rawQ, correct, wrong, blank, dropped };
}
