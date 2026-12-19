import { QUESTIONS } from '../../reference';

/* ---------- answer keys: "A B C D", "?" = dropped, "A|D" = several accepted ---------- */

export interface KeyEntry {
  q: number;
  correct: string[];
  dropped: boolean;
}

export interface Parsed<T> {
  items: T[];
  tokens: string[];
  bad: number[];
  errors: string[];
}

const stripNo = (t: string) => t.replace(/^\d+[:.)=]/, '');
const tokenize = (text: string) => text.trim().split(/[\s,;]+/).filter(Boolean).map((t) => stripNo(t.toUpperCase())).filter(Boolean);

export function parseKey(text: string): Parsed<KeyEntry> {
  const tokens = tokenize(text);
  const bad: number[] = [];
  const items = tokens.map((t, i) => {
    if (t === '?') return { q: i + 1, correct: [], dropped: true };
    const opts = t.split('|').filter(Boolean);
    const ok = opts.length > 0 && opts.every((o) => /^[ABCD]$/.test(o)) && new Set(opts).size === opts.length;
    if (!ok) bad.push(i + 1);
    return { q: i + 1, correct: [...new Set(opts)].sort(), dropped: false };
  });
  const errors: string[] = [];
  if (tokens.length !== QUESTIONS) errors.push(`${tokens.length} answers; the key needs exactly ${QUESTIONS}.`);
  if (bad.length) errors.push(`Not understood at question ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? '…' : ''}. Use A–D, A|D for several, ? to drop.`);
  return { items, tokens, bad, errors };
}

export function formatKey(entries: KeyEntry[]): string {
  const sorted = [...entries].sort((a, b) => a.q - b.q);
  const toks = sorted.map((e) => (e.dropped ? '?' : e.correct.join('|') || '?'));
  return chunk(toks, 10).map((r) => r.join(' ')).join('\n');
}

/* ---------- sheet responses: A–D, "-" blank, "*" several marks ---------- */

export function parseResponses(text: string): Parsed<string> {
  // Either one character per question ("ABCD-*…", spaces optional) or numbered tokens ("12:A").
  const raw = text.trim().split(/[\s,;]+/).filter(Boolean);
  const perChar = raw.every((t) => /^[A-Da-d\-*._?]+$/.test(t));
  const tokens = perChar ? raw.join('').toUpperCase().split('') : tokenize(text);
  const bad: number[] = [];
  const items = tokens.map((t, i) => {
    const v = t === '.' || t === '_' ? '-' : t === '?' ? '*' : t;
    if (!/^[ABCD\-*]$/.test(v)) bad.push(i + 1);
    return v;
  });
  const errors: string[] = [];
  if (tokens.length !== QUESTIONS) errors.push(`${tokens.length} responses; a sheet has exactly ${QUESTIONS}.`);
  if (bad.length) errors.push(`Not understood at question ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? '…' : ''}. Use A–D, - for blank, * for several marks.`);
  return { items, tokens, bad, errors };
}

export function formatResponses(s: string): string {
  return chunk(s.split(''), 10).map((r) => r.join(' ')).join('\n');
}

function chunk<T>(a: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
}

/** Read-only preview: question number and parsed answer, invalid ones in red. */
export function AnswerGrid({ tokens, bad, label }: { tokens: string[]; bad: number[]; label: string }) {
  const badSet = new Set(bad);
  return (
    <div className="qgrid" role="list" aria-label={label}>
      {tokens.slice(0, QUESTIONS + 20).map((t, i) => (
        <div key={i} role="listitem">
          <span className="q">{i + 1}</span>
          <span className={badSet.has(i + 1) ? 'bad' : t === '?' ? 'drop' : undefined}>{t === '?' ? 'drop' : t}</span>
        </div>
      ))}
    </div>
  );
}
