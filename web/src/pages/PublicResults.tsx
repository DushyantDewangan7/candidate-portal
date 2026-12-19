import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useAction, useLoad } from '../hooks';
import { arr, dateTime, dec, notPublishedText, num, pick } from '../fmt';
import { departmentName } from '../reference';
import { AppBar, DL, Field, Panel, Problem, Section, Stamp, Table } from '../ui';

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
      <AppBar showUser={false} />
      <main id="main" className="page narrow">
        <div className="page-head">
          <div>
            <h1>Look up a result</h1>
            <p className="meta">Enter the roll number from the admit card and the date of birth from the application.</p>
          </div>
          <p className="small muted">
            Candidates can <Link to="/login">sign in</Link> to see how their marks were worked out.
          </p>
        </div>

        <Section title="Your details" icon="search">
          <form className="form" onSubmit={onSubmit}>
            <div className="form-grid">
              <Field label="Roll number" htmlFor="roll" hint="As printed on the admit card, for example C0000001">
                <input id="roll" type="text" className="mono" inputMode="numeric" autoComplete="off" value={rollNo} onChange={(e) => setRollNo(e.target.value)} required />
              </Field>
              <Field label="Date of birth" htmlFor="dob">
                <input id="dob" type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
              </Field>
            </div>
            <div className="actions">
              <button type="submit" className="btn primary" disabled={lookup.busy || !rollNo.trim() || !dob}>
                {lookup.busy ? 'Looking up…' : 'Show result'}
              </button>
              <span className="hint">Results appear here only from the published minute. Nobody, Board staff included, sees them earlier.</span>
            </div>
          </form>
        </Section>

        <Section title="Result" icon="award">
          <div aria-live="polite" className="stack">
            {lookup.error ? (
              lookup.error.status === 404 ? (
                <p className="note">{lookup.error.code === 'not_published' ? notPublishedText(lookup.error) : 'No published result matches that roll number and date of birth. Check both and try again.'}</p>
              ) : lookup.error.status === 429 ? (
                <p className="note warn">Too many lookups from this connection. Wait a minute and try again.</p>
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

        <Section title="Published revisions" icon="list">
          <Panel state={revisions} what="Revision history">
            {(d) => (
              <Table
                rows={arr(d, 'revisions')}
                empty="No result has been published yet."
                columns={[
                  { key: 'revisionNo', label: 'Revision', render: (r: any) => pick(r, 'revisionNo', 'revision', 'no', 'id') },
                  { key: 'publishedAt', label: 'Published', render: (r: any) => dateTime(pick(r, 'publishedAt', 'visibleFrom')) },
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
        {pick(r, 'maskedName') && <strong style={{ fontSize: 16 }}>{pick(r, 'maskedName')}</strong>}
        <span className="chip">{pick(r, 'candidateId')}</span>
        {pick(r, 'revisionNo') != null && <Stamp tone="info">Revision {pick(r, 'revisionNo')}</Stamp>}
      </div>
      <div className="figs">
        <div className="fig">
          <div className="v">{dec(pick(r, 'normalised'))}</div>
          <div className="caps">Normalised marks</div>
        </div>
        <div className="fig">
          <div className="v">{num(pick(r, 'rank'))}</div>
          <div className="caps">Rank</div>
        </div>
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
      <DL
        rows={[
          ['Raw marks', <span className="tnum">{dec(pick(r, 'raw'))}</span>],
          ['Answers', <span className="tnum">{num(marks.correct)} correct, {num(marks.wrong)} wrong, {num(marks.blank)} blank, {num(marks.dropped)} dropped</span>],
          ['Shift', <span className="chip">{pick(r, 'shiftId') ?? '—'}</span>],
          ['Published', <span>{dateTime(pick(r, 'publishedAt'))} IST</span>],
          pick(r, 'reason') ? ['Reason', pick(r, 'reason')] : null,
        ]}
      />
      {history.length > 1 && (
        <Table
          rows={history}
          caption="Your result in every published revision"
          rowKey={(h: any) => String(h.revisionNo)}
          columns={[
            { key: 'revisionNo', label: 'Revision' },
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
