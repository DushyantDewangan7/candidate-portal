import type { ReactNode } from 'react';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { arr, dateOnly, dateTime, dec, notPublishedText, num, pick, shortHash, signed } from '../../fmt';
import { departmentName } from '../../reference';
import { DL, Panel, Problem, Section, Stamp } from '../../ui';

/** One column of the "how your marks were worked out" table. */
interface Col {
  label: string;
  correct?: number;
  dropped?: number;
  wrong?: number;
  blank?: number;
  raw?: number;
  shiftMean?: number;
  shiftSd?: number;
  allMean?: number;
  allSd?: number;
  normalised?: number;
  rank?: number;
}

/**
 * Columns from scoring: the provisional-key score (explain.raw.before), then one per published
 * revision (/results/me/revisions). Mean and SD are known for the revision whose normalisation
 * version the explanation carries.
 */
function columnsFrom(explain: any, revisions: any): Col[] {
  const cols: Col[] = [];
  const before = pick(explain, 'raw.before');
  if (before) cols.push({ label: 'Provisional key', correct: before.correct, dropped: before.dropped, wrong: before.wrong, blank: before.blank, raw: before.marks ?? before.rawQ / 4 });
  const norm = pick(explain, 'normalisation') ?? {};
  const stats = (version: unknown) =>
    version != null && Number(version) === Number(norm.version)
      ? { shiftMean: pick(norm, 'shift.mean'), shiftSd: pick(norm, 'shift.sd'), allMean: pick(norm, 'overall.mean'), allSd: pick(norm, 'overall.sd') }
      : {};
  const revs: any[] = arr(revisions, 'revisions');
  for (const rv of revs) {
    const r = rv.result ?? {};
    cols.push({
      label: `Revision ${rv.revisionNo}`,
      correct: r.correct,
      dropped: r.dropped,
      wrong: r.wrong,
      blank: r.blank,
      raw: r.raw ?? (r.rawQ != null ? r.rawQ / 4 : undefined),
      normalised: r.normalised != null ? Number(r.normalised) : undefined,
      rank: r.rank,
      ...stats(r.normalisationVersion),
    });
  }
  if (!revs.length && explain) {
    const after = pick(explain, 'raw.after') ?? {};
    cols.push({
      label: `Revision ${pick(explain, 'revisionNo') ?? ''}`.trim(),
      correct: after.correct,
      dropped: after.dropped,
      wrong: after.wrong,
      blank: after.blank,
      raw: after.marks,
      normalised: norm.normalised != null ? Number(norm.normalised) : undefined,
      rank: pick(explain, 'rank'),
      ...stats(norm.version),
    });
  }
  return cols;
}

export function CandidateResult() {
  const explain = useLoad(() => api('scoring', '/results/me/explain'));
  const revisions = useLoad(() => api('scoring', '/results/me/revisions'));
  const published = useLoad(() => api('public-query', '/revisions', { token: null }));
  const sheet = useAction(() => api('scanning', '/sheets/me'));

  const e: any = explain.data;
  const cols = columnsFrom(e, revisions.data);
  const revCols = cols.filter((c) => c.label.startsWith('Revision'));
  const current = revCols[revCols.length - 1];
  const prev = revCols.length > 1 ? revCols[revCols.length - 2] : undefined;
  const pubList: any[] = arr(published.data, 'revisions').slice().sort((a, b) => Number(b.revisionNo) - Number(a.revisionNo));
  const latestPub = pubList[0];
  const prevPub = pubList[1];
  const changes: any[] = arr(e, 'changes');
  const trace = pick(e, 'trace') ?? {};
  const merit = pubList.find((p) => Number(p.revisionNo) === Number(pick(e, 'revisionNo')));
  const sheetUrl = (() => {
    const list: any[] = arr(sheet.result, 'sheets');
    return list.length ? pick(list[list.length - 1], 'imageUrl') : pick(sheet.result, 'imageUrl', 'url');
  })();
  const sel = pick(e, 'selection');

  return (
    <main id="main" className="wrap page">
      <div className="title-line">
        <h1>Your result</h1>
        {latestPub && <Stamp>Revision {latestPub.revisionNo} · current</Stamp>}
        {latestPub && (
          <span className="small muted">
            Published <span className="mono">{dateTime(pick(latestPub, 'publishedAt', 'visibleFrom'))} IST</span>
          </span>
        )}
      </div>

      {latestPub && prevPub && (
        <section className="callout" aria-labelledby="why-rev">
          <h2 id="why-rev" style={{ fontSize: 19 }}>
            Revision {latestPub.revisionNo} replaces revision {prevPub.revisionNo} ({dateOnly(pick(prevPub, 'publishedAt', 'visibleFrom'))})
          </h2>
          <p>
            <strong>Reason given by the Board:</strong> {pick(latestPub, 'reason') ?? 'not stated'}
          </p>
          {current && prev && current.normalised != null && prev.normalised != null && (
            <p>
              Your normalised marks went from <span className="mono">{dec(prev.normalised)}</span> to <span className="mono">{dec(current.normalised)}</span>
              {current.rank != null && prev.rank != null && (
                <>
                  {' '}and your rank from <span className="mono">{num(prev.rank)}</span> to <span className="mono">{num(current.rank)}</span>
                </>
              )}
              .
            </p>
          )}
        </section>
      )}

      {e && (
        <p className={sel ? 'boxed tone-ok' : 'muted'} style={{ alignSelf: 'flex-start' }}>
          {sel ? (
            <>
              <strong className="caps tone-ok">Selected:</strong> {departmentName(sel)}
            </>
          ) : (
            'Not selected in this revision.'
          )}
        </p>
      )}

      <div className="row">
        <div className="col-main">
          <Section n={1} title="How your marks were worked out">
            <Panel state={explain} what="Your marks" notFound={(x) => <p>{notPublishedText(x)}</p>}>
              {() =>
                cols.length === 0 ? (
                  <p className="muted">No marks to show yet.</p>
                ) : (
                  <>
                    <MarksTable cols={cols} />
                    {current && current.raw != null && current.shiftMean != null && current.shiftSd != null && current.allSd != null && current.allMean != null && (
                      <p className="formula">
                        ({dec(current.raw)} − {dec(current.shiftMean)}) ÷ {dec(current.shiftSd)} × {dec(current.allSd)} + {dec(current.allMean)} = {dec(current.normalised)}
                      </p>
                    )}
                    {pick(e, 'normalisation.sdOverride') != null && (
                      <p className="note warn">This normalisation used a corrected SD for your shift ({dec(pick(e, 'normalisation.sdOverride'))}).</p>
                    )}
                  </>
                )
              }
            </Panel>
          </Section>

          <Section n={2} title="Why your raw marks changed after the final key">
            <Panel state={explain} what="The key changes" notFound={<p className="muted">Nothing to explain yet.</p>}>
              {() => <ChangesTable rows={changes} />}
            </Panel>
          </Section>
        </div>

        <aside className="col-aside">
          <Section n={3} title="Where these marks come from">
            <Panel state={explain} what="The traceability record" notFound={<p className="muted">Not available yet.</p>}>
              {() => (
                <DL
                  stacked
                  rows={[
                    ['Answer sheet', <span className="mono">{pick(trace, 'sheetId') ?? '—'}{pick(e, 'normalisation.shiftId') ? ` · shift ${pick(e, 'normalisation.shiftId')}` : ''}</span>],
                    ['Sheet image fingerprint', <span className="mono break">{pick(trace, 'imageSha256') ? `sha256 ${shortHash(pick(trace, 'imageSha256'))}` : '—'}</span>],
                    ['Answer key', <span className="mono">{pick(trace, 'finalKey.version') != null ? `final v${pick(trace, 'finalKey.version')}` : '—'}{pick(trace, 'provisionalKey.version') != null ? ` (provisional v${pick(trace, 'provisionalKey.version')})` : ''}</span>],
                    ['Normalisation', <span className="mono">{pick(trace, 'normalisationVersion') != null ? `v${pick(trace, 'normalisationVersion')}` : '—'} (revision {pick(e, 'revisionNo')})</span>],
                    ['Merit list fingerprint', <span className="mono break">{shortHash(pick(merit, 'meritHash'))}</span>],
                  ]}
                />
              )}
            </Panel>
            <div className="actions">
              <button type="button" className="btn" disabled={sheet.busy} onClick={() => sheet.run()}>
                {sheet.busy ? 'Getting the link…' : 'View my answer sheet'}
              </button>
              {sheetUrl && (
                <a href={sheetUrl} target="_blank" rel="noopener noreferrer" className="strong">
                  Open sheet image
                </a>
              )}
            </div>
            <Problem error={sheet.error} what="Your answer sheet" />
            <p className="small muted">Only you can open your sheet. Links expire after 5 minutes.</p>
          </Section>

          <Section n={4} title="Revision history">
            <Panel state={published} what="Revision history">
              {() =>
                pubList.length === 0 ? (
                  <p className="muted small">No revision published yet.</p>
                ) : (
                  <ol className="ruled roomy">
                    {pubList.map((r, i) => (
                      <li key={String(r.revisionNo ?? i)}>
                        <span className="title-line" style={{ gap: '4px 8px' }}>
                          <strong>Revision {r.revisionNo}</strong>
                          <span className="mono small">{dateTime(pick(r, 'publishedAt', 'visibleFrom'))}</span>
                          {i === 0 ? <Stamp tone="ok" small>current</Stamp> : <Stamp tone="neutral" small>replaced</Stamp>}
                        </span>
                        <span className="muted">{pick(r, 'reason') ?? ''}{i > 0 ? ' Still viewable, never edited.' : ''}</span>
                      </li>
                    ))}
                  </ol>
                )
              }
            </Panel>
          </Section>
        </aside>
      </div>
    </main>
  );
}

function MarksTable({ cols }: { cols: Col[] }) {
  const last = cols.length - 1;
  const cell = (c: Col, i: number, v: unknown, fmt: (x: any) => string, strong = false) =>
    v == null ? (
      <td key={i} className="num muted">
        {i === 0 && /Provisional/.test(c.label) ? 'not computed' : '—'}
      </td>
    ) : (
      <td key={i} className="num mono" style={strong && i === last ? { fontWeight: 600 } : undefined}>
        {fmt(v)}
      </td>
    );
  const meanSd = (m?: number, s?: number, prevS?: number) =>
    m == null || s == null ? null : (
      <>
        {dec(m)} · {prevS != null && prevS !== s ? <strong>{dec(s)}</strong> : dec(s)}
      </>
    );
  const rows: Array<{ label: string; strong?: boolean; render: (c: Col, i: number) => ReactNode }> = [
    { label: 'Correct', render: (c, i) => cell(c, i, c.correct, num) },
    { label: 'Dropped (mark for everyone)', render: (c, i) => cell(c, i, c.dropped, num) },
    { label: 'Wrong (−0.25 each)', render: (c, i) => cell(c, i, c.wrong, num) },
    { label: 'Blank', render: (c, i) => cell(c, i, c.blank, num) },
    { label: 'Raw marks', strong: true, render: (c, i) => cell(c, i, c.raw, (x) => dec(x), true) },
    {
      label: 'Shift mean · SD',
      render: (c, i) =>
        c.shiftMean == null ? cell(c, i, null, num) : (
          <td key={i} className="num mono">
            {meanSd(c.shiftMean, c.shiftSd, i > 0 ? cols[i - 1].shiftSd : undefined)}
          </td>
        ),
    },
    {
      label: 'All shifts mean · SD',
      render: (c, i) =>
        c.allMean == null ? cell(c, i, null, num) : (
          <td key={i} className="num mono">
            {meanSd(c.allMean, c.allSd)}
          </td>
        ),
    },
    { label: 'Normalised marks', strong: true, render: (c, i) => cell(c, i, c.normalised, (x) => dec(x), true) },
    { label: 'Rank', strong: true, render: (c, i) => cell(c, i, c.rank, num, true) },
  ];
  return (
    <div className="tbl-wrap">
      <table className="t" style={{ minWidth: 200 + cols.length * 130 }}>
        <thead>
          <tr>
            <th scope="col">Step</th>
            {cols.map((c) => (
              <th key={c.label} scope="col" className="num">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <th scope="row" style={r.strong ? { fontWeight: 600 } : undefined}>
                {r.label}
              </th>
              {cols.map((c, i) => r.render(c, i))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ChangesTable({ rows }: { rows: any[] }) {
  if (!rows.length) return <p className="muted">The final key did not change any answer that affects your sheet.</p>;
  const marks = (r: any, k: 'before' | 'after') => {
    const q = pick(r, `${k}Q`);
    return q != null ? Number(q) / 4 : Number(pick(r, k, `${k}Marks`) ?? 0);
  };
  const total = rows.reduce((s, r) => s + (marks(r, 'after') - marks(r, 'before')), 0);
  return (
    <>
      <p className="small muted">These are the key changes that touched your sheet.</p>
      <div className="tbl-wrap">
        <table className="t" style={{ minWidth: 600 }}>
          <thead>
            <tr>
              <th scope="col">Q</th>
              <th scope="col">What the experts changed</th>
              <th scope="col">You marked</th>
              <th scope="col" className="num">Before</th>
              <th scope="col" className="num">After</th>
              <th scope="col" className="num">Change</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const b = marks(r, 'before');
              const a = marks(r, 'after');
              const d = a - b;
              const marked = String(pick(r, 'marked', 'response') ?? '');
              return (
                <tr key={String(pick(r, 'q', 'questionNo') ?? i)}>
                  <th scope="row" className="mono">{pick(r, 'q', 'questionNo')}</th>
                  <td>{pick(r, 'change', 'description')}</td>
                  <td className="mono">{marked === '-' ? 'blank' : marked === '*' ? 'several' : marked}</td>
                  <td className="num mono">{signed(b)}</td>
                  <td className="num mono">{signed(a)}</td>
                  <td className={`num mono ${d > 0 ? 'up' : d < 0 ? 'down' : ''}`}>{signed(d)}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              <td />
              <td />
              <td />
              <td />
              <td className="num mono">{signed(total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </>
  );
}
