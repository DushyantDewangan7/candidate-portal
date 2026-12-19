import type { ReactNode } from 'react';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { arr, dateOnly, dateTime, dec, notPublishedText, num, pick, shortHash, signed } from '../../fmt';
import { departmentName } from '../../reference';
import { DL, Icon, IconTile, Panel, Problem, Section, Stamp } from '../../ui';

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

  const shiftOf = pick(e, 'normalisation.shiftId');
  return (
    <main id="main" className="page">
      <div className="page-head">
        <div className="stack tight">
          <h1>Your result</h1>
          {latestPub && (
            <div className="title-line">
              <Stamp tone="info">Revision {latestPub.revisionNo}, current</Stamp>
              <span className="small muted">
                Published {dateTime(pick(latestPub, 'publishedAt', 'visibleFrom'))} IST
              </span>
            </div>
          )}
        </div>
      </div>

      {latestPub && prevPub && (
        <section className="card banner" aria-labelledby="why-rev">
          <IconTile name="info" tone="info" />
          <div className="banner-body">
            <h2 id="why-rev">
              Revision {latestPub.revisionNo} replaces revision {prevPub.revisionNo} ({dateOnly(pick(prevPub, 'publishedAt', 'visibleFrom'))})
            </h2>
            <p>
              <span className="muted">Reason given by the Board:</span> {pick(latestPub, 'reason') ?? 'not stated'}
            </p>
            {current && prev && current.normalised != null && prev.normalised != null && (
              <p>
                Your normalised marks went from <strong className="tnum">{dec(prev.normalised)}</strong> to <strong className="tnum">{dec(current.normalised)}</strong>
                {current.rank != null && prev.rank != null && (
                  <>
                    {' '}and your rank from <strong className="tnum">{num(prev.rank)}</strong> to <strong className="tnum">{num(current.rank)}</strong>
                  </>
                )}
                .
              </p>
            )}
          </div>
        </section>
      )}

      {e && current && (
        <section className="card" aria-label="Result summary">
          <div className="figs">
            <div className="fig">
              <div className="v">{dec(current.normalised)}</div>
              <div className="caps">Normalised marks</div>
            </div>
            <div className="fig">
              <div className="v">{num(current.rank)}</div>
              <div className="caps">Rank</div>
            </div>
            {current.raw != null && (
              <div className="fig">
                <div className="v" style={{ borderBottomColor: 'transparent' }}>{dec(current.raw)}</div>
                <div className="caps">Raw marks on the final key</div>
              </div>
            )}
          </div>
          {sel ? (
            <p className="title-line">
              <Stamp tone="ok">Selected</Stamp>
              <span className="strong">{departmentName(sel)}</span>
            </p>
          ) : (
            <p className="title-line">
              <Stamp tone="neutral">Not selected</Stamp>
              <span className="small muted">in this revision</span>
            </p>
          )}
        </section>
      )}
      {e && !current && (
        <p className="title-line">
          {sel ? (
            <>
              <Stamp tone="ok">Selected</Stamp> <span className="strong">{departmentName(sel)}</span>
            </>
          ) : (
            <Stamp tone="neutral">Not selected in this revision</Stamp>
          )}
        </p>
      )}

      <div className="grid-main">
        <div className="col-main">
          <Section title="How your marks were worked out" icon="chart">
            <Panel state={explain} what="Your marks" notFound={(x) => <p>{notPublishedText(x)}</p>}>
              {() =>
                cols.length === 0 ? (
                  <p className="muted">No marks to show yet.</p>
                ) : (
                  <>
                    <MarksTable cols={cols} />
                    {current && current.raw != null && current.shiftMean != null && current.shiftSd != null && current.allSd != null && current.allMean != null && (
                      <div className="stack tight">
                        <span className="caps">Normalisation for revision {String(current.label).replace(/^Revision /, '')}</span>
                        <p className="formula">
                          ({dec(current.raw)} − {dec(current.shiftMean)}) ÷ {dec(current.shiftSd)} × {dec(current.allSd)} + {dec(current.allMean)} = {dec(current.normalised)}
                        </p>
                      </div>
                    )}
                    {pick(e, 'normalisation.sdOverride') != null && (
                      <p className="note warn">This normalisation used a corrected SD for your shift ({dec(pick(e, 'normalisation.sdOverride'))}).</p>
                    )}
                  </>
                )
              }
            </Panel>
          </Section>

          <Section title="Why your marks changed" icon="key">
            <Panel state={explain} what="The key changes" notFound={<p className="muted">Nothing to explain yet.</p>}>
              {() => <ChangesTable rows={changes} />}
            </Panel>
          </Section>
        </div>

        <aside className="col-aside" aria-label="Records">
          <Section title="Where these marks come from" icon="hash">
            <Panel state={explain} what="The traceability record" notFound={<p className="muted">Not available yet.</p>}>
              {() => (
                <DL
                  stacked
                  rows={[
                    [
                      'Answer sheet',
                      <span className="title-line" style={{ gap: 6 }}>
                        <span className="chip">{pick(trace, 'sheetId') ?? '—'}</span>
                        {shiftOf ? <span className="chip">shift {shiftOf}</span> : null}
                      </span>,
                    ],
                    ['Sheet image fingerprint', <span className="chip">{pick(trace, 'imageSha256') ? `sha256 ${shortHash(pick(trace, 'imageSha256'))}` : '—'}</span>],
                    [
                      'Answer key',
                      <span className="title-line" style={{ gap: 6 }}>
                        <span className="chip">{pick(trace, 'finalKey.version') != null ? `final v${pick(trace, 'finalKey.version')}` : '—'}</span>
                        {pick(trace, 'provisionalKey.version') != null ? <span className="chip">provisional v{pick(trace, 'provisionalKey.version')}</span> : null}
                      </span>,
                    ],
                    [
                      'Normalisation',
                      <span className="title-line" style={{ gap: 6 }}>
                        <span className="chip">{pick(trace, 'normalisationVersion') != null ? `v${pick(trace, 'normalisationVersion')}` : '—'}</span>
                        <span className="small muted">for revision {pick(e, 'revisionNo')}</span>
                      </span>,
                    ],
                    ['Merit list fingerprint', <span className="chip">{shortHash(pick(merit, 'meritHash'))}</span>],
                  ]}
                />
              )}
            </Panel>
            <div className="actions">
              <button type="button" className="btn" disabled={sheet.busy} onClick={() => sheet.run()}>
                <Icon name="scan" size={18} />
                {sheet.busy ? 'Getting the link…' : 'View my answer sheet'}
              </button>
              {sheetUrl && (
                <a href={sheetUrl} target="_blank" rel="noopener noreferrer" className="linkish">
                  Open sheet image
                  <Icon name="external" size={16} />
                </a>
              )}
            </div>
            <Problem error={sheet.error} what="Your answer sheet" />
            <p className="hint">Only you can open your sheet. Links expire after 5 minutes.</p>
          </Section>

          <Section title="Revision history" icon="list">
            <Panel state={published} what="Revision history">
              {() =>
                pubList.length === 0 ? (
                  <p className="muted small">No revision published yet.</p>
                ) : (
                  <ol className="timeline">
                    {pubList.map((r, i) => (
                      <li key={String(r.revisionNo ?? i)} className={i === 0 ? 'now' : undefined}>
                        <span className="title-line" style={{ gap: '4px 8px' }}>
                          <strong>Revision {r.revisionNo}</strong>
                          {i === 0 ? <Stamp tone="ok" small>Current</Stamp> : <Stamp tone="neutral" small>Replaced</Stamp>}
                        </span>
                        <span className="small muted">{dateTime(pick(r, 'publishedAt', 'visibleFrom'))} IST</span>
                        {pick(r, 'reason') && <span className="small">{pick(r, 'reason')}</span>}
                        {i > 0 && <span className="small muted">Still viewable, never edited.</span>}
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
      <td key={i} className="num" style={strong && i === last ? { fontWeight: 600 } : undefined}>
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
          <td key={i} className="num">
            {meanSd(c.shiftMean, c.shiftSd, i > 0 ? cols[i - 1].shiftSd : undefined)}
          </td>
        ),
    },
    {
      label: 'All shifts mean · SD',
      render: (c, i) =>
        c.allMean == null ? cell(c, i, null, num) : (
          <td key={i} className="num">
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
      <p className="small muted">These are the answer-key changes that touched your sheet.</p>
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
                  <td className="num">{signed(b)}</td>
                  <td className="num">{signed(a)}</td>
                  <td className={`num ${d > 0 ? 'up' : d < 0 ? 'down' : ''}`}>{signed(d)}</td>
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
              <td className="num">{signed(total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </>
  );
}
