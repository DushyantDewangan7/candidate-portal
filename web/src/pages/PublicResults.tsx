import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useAction, useLoad } from '../hooks';
import { arr, dateTime, dec, notPublishedText, num, pick } from '../fmt';
import { departmentName } from '../reference';
import { DL, Field, Masthead, Panel, Problem, Section, Stamp, Table } from '../ui';

export function PublicResultsPage() {
  const [rollNo, setRollNo] = useState('');
  const [dob, setDob] = useState('');
  const lookup = useAction((rollNo: string, dob: string) => api('public-query', '/results/lookup', { body: { rollNo, dob }, token: null }));
  const revisions = useLoad(() => api('public-query', '/revisions', { token: null }));

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    lookup.run(rollNo.trim(), dob);
  };

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <Masthead subtitle="Result lookup" showUser={false} />
      <main id="main" className="wrap page">
        <div className="page-head">
          <div>
            <h1>Look up a result</h1>
            <p className="meta">Enter the roll number from the admit card and the date of birth from the application.</p>
          </div>
          <p className="small muted">
            Candidates can <Link to="/login">sign in</Link> to see how their marks were worked out.
          </p>
        </div>

        <div className="row">
          <Section n={1} title="Your details" className="col">
            <form className="form" onSubmit={onSubmit}>
              <Field label="Roll number" htmlFor="roll" hint="As printed on the admit card, for example C0000001">
                <input id="roll" type="text" className="mono" inputMode="numeric" autoComplete="off" value={rollNo} onChange={(e) => setRollNo(e.target.value)} required />
              </Field>
              <Field label="Date of birth" htmlFor="dob">
                <input id="dob" type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
              </Field>
              <div className="actions">
                <button type="submit" className="btn primary" disabled={lookup.busy || !rollNo.trim() || !dob}>
                  {lookup.busy ? 'Looking up…' : 'Show result'}
                </button>
              </div>
              <p className="hint">Results appear here only from the published minute. Nobody, Board staff included, sees them earlier.</p>
            </form>
          </Section>

          <Section n={2} title="Result" className="col-2">
            <div aria-live="polite" className="stack">
              {lookup.error ? (
                lookup.error.status === 404 ? (
                  <p>{lookup.error.code === 'not_published' ? notPublishedText(lookup.error) : 'No published result matches that roll number and date of birth. Check both and try again.'}</p>
                ) : lookup.error.status === 429 ? (
                  <p>Too many lookups from this connection. Wait a minute and try again.</p>
                ) : (
                  <Problem error={lookup.error} what="The result" />
                )
              ) : lookup.result ? (
                <ResultCard r={lookup.result} />
              ) : (
                <p className="muted">Fill in your details to see your result.</p>
              )}
            </div>
          </Section>
        </div>

        <Section n={3} title="Published revisions">
          <Panel state={revisions} what="Revision history">
            {(d) => (
              <Table
                rows={arr(d, 'revisions')}
                empty="No result has been published yet."
                columns={[
                  { key: 'revisionNo', label: 'Revision', mono: true, render: (r: any) => pick(r, 'revisionNo', 'revision', 'no', 'id') },
                  { key: 'publishedAt', label: 'Published', mono: true, render: (r: any) => dateTime(pick(r, 'publishedAt', 'visibleFrom')) },
                  { key: 'count', label: 'Candidates', num: true, render: (r: any) => num(pick(r, 'count')) },
                  { key: 'reason', label: 'Reason', render: (r: any) => pick(r, 'reason', 'note') ?? '—' },
                ]}
              />
            )}
          </Panel>
        </Section>
      </main>
    </>
  );
}

function ResultCard({ r }: { r: any }) {
  const sel = pick(r, 'selection');
  const marks = pick(r, 'marks') ?? {};
  const history: any[] = arr(r, 'history');
  return (
    <div className="stack">
      <div className="title-line">
        {pick(r, 'maskedName') && <strong>{pick(r, 'maskedName')}</strong>}
        <span className="mono">{pick(r, 'candidateId')}</span>
        {pick(r, 'revisionNo') != null && <Stamp>Revision {pick(r, 'revisionNo')}</Stamp>}
      </div>
      <div className="figs">
        <div className="fig">
          <div className="v">{dec(pick(r, 'normalised'))}</div>
          <div className="caps">normalised marks</div>
        </div>
        <div className="fig">
          <div className="v">{num(pick(r, 'rank'))}</div>
          <div className="caps">rank</div>
        </div>
      </div>
      {sel ? (
        <p className="boxed tone-ok">
          <strong className="caps tone-ok">Selected:</strong> {departmentName(sel)}
        </p>
      ) : (
        <p className="muted">Not selected in this revision.</p>
      )}
      <DL
        rows={[
          ['Raw marks', <span className="mono">{dec(pick(r, 'raw'))}</span>],
          ['Answers', <span className="mono">{num(marks.correct)} correct · {num(marks.wrong)} wrong · {num(marks.blank)} blank · {num(marks.dropped)} dropped</span>],
          ['Shift', <span className="mono">{pick(r, 'shiftId') ?? '—'}</span>],
          ['Published', <span className="mono">{dateTime(pick(r, 'publishedAt'))} IST</span>],
          pick(r, 'reason') ? ['Reason', pick(r, 'reason')] : null,
        ]}
      />
      {history.length > 1 && (
        <Table
          rows={history}
          caption="Your result in every published revision"
          rowKey={(h: any) => String(h.revisionNo)}
          columns={[
            { key: 'revisionNo', label: 'Revision', mono: true },
            { key: 'normalised', label: 'Normalised', num: true, render: (h: any) => dec(h.normalised) },
            { key: 'rank', label: 'Rank', num: true, render: (h: any) => num(h.rank) },
            { key: 'selection', label: 'Selected', render: (h: any) => (h.selection ? departmentName(h.selection) : 'No') },
            { key: 'reason', label: 'Reason', render: (h: any) => h.reason ?? '—' },
          ]}
        />
      )}
    </div>
  );
}
