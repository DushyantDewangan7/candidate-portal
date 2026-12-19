import { useEffect, useState, type FormEvent } from 'react';
import { api, useSession } from '../../api';
import { useAction, useLoad, usePoll, type Loaded } from '../../hooks';
import { arr, dateTime, dec, humanize, num, pct, pick, shortHash, toLocalInput } from '../../fmt';
import { departments, districtName } from '../../reference';
import { Data, Field, Kpis, Panel, Pending, Problem, Progress, Section, Stamp, StatusStamp, Table, Tick, Updated } from '../../ui';

const sideLinks = [
  ['overview', 'Overview'],
  ['alloc', 'Allocation'],
  ['cancel', 'Centres and seats'],
  ['cards', 'Admit cards'],
  ['publish', 'Publication'],
  ['norm', 'Normalisation'],
  ['vacancies', 'Vacancies'],
  ['revisions', 'Revisions'],
] as const;

const runLabel = (r: any) => shortHash(pick(r, 'id'));

export function ControllerPage() {
  const stats = usePoll(() => api('exam-ops', '/stats'), 10000);
  const centres = useLoad(() => api('exam-ops', '/centres'));
  const runs = usePoll(() => api('exam-ops', '/allocation/runs'), 5000);
  const s: any = stats.data;
  const centreList: any[] = arr(centres.data, 'centres');
  const overCapacity = centreList.reduce((n, c) => n + Object.values((c?.shifts ?? {}) as Record<string, any>).filter((x) => Number(x?.assigned) > Number(x?.seats)).length, 0);

  return (
    <div className="with-side">
      <nav className="side" aria-label="Controller sections">
        <div className="side-in">
          {sideLinks.map(([id, label]) => (
            <a key={id} href={`#${id}`}>
              {label}
            </a>
          ))}
        </div>
      </nav>
      <main id="main" className="side-main">
        <h1 id="overview">Controller of examinations</h1>

        <Kpis
          items={[
            { label: 'Confirmed candidates', value: num(pick(s, 'candidates')) },
            { label: 'Seats in use', value: num(pick(s, 'seated')), of: s ? num(pick(s, 'seats')) : undefined },
            { label: 'Centre-shifts over capacity', value: centres.data ? num(overCapacity) : '—', tone: centres.data && overCapacity === 0 ? 'ok' : centres.data ? 'danger' : undefined },
            { label: 'Accessibility needs met', value: num(pick(s, 'accessibilityMet')), of: s ? num(pick(s, 'accessibilityNeeded')) : undefined },
            { label: 'Centres open', value: num(pick(s, 'centres')), of: s && pick(s, 'cancelledCentres') ? `${num(Number(s.centres) + Number(s.cancelledCentres))}` : undefined },
          ]}
        />
        {stats.error && !stats.data && <Problem error={stats.error} what="The overview figures" />}

        <AllocationRuns runs={runs} />
        <CancelCentre centres={centreList} centresState={centres} onDone={() => { centres.reload(); runs.reload(); stats.reload(); }} />
        <AdmitCardRuns />
        <Publication />
        <Normalisation />
        <Vacancies />
        <Revisions />
      </main>
    </div>
  );
}

/* ---------- 1. allocation ---------- */

function AllocationRuns({ runs }: { runs: Loaded<any> }) {
  const start = useAction(() => api('exam-ops', '/allocation/runs', { body: {} }));
  const list: any[] = arr(runs.data, 'runs');
  // A re-run on the same input must give the same output: compare with the previous FULL run on that input.
  const verdict = (r: any, i: number) => {
    const st = String(r.status ?? '');
    if (st === 'FAILED') return <span className="tone-danger">{r.failureReason ?? 'Failed'}</span>;
    if (st !== 'COMPLETED') return <StatusStamp status={st} />;
    if (r.kind === 'CENTRE_CANCELLED') return <Stamp tone="ok" small>Nobody else moved</Stamp>;
    const earlier = list.slice(i + 1).find((x) => x.kind === 'FULL' && x.status === 'COMPLETED' && x.inputHash === r.inputHash);
    if (earlier) {
      return earlier.outputHash === r.outputHash ? <Stamp tone="ok" small>Identical to {runLabel(earlier)}</Stamp> : <Stamp tone="danger" small>Differs from {runLabel(earlier)}</Stamp>;
    }
    const outside = Number(r.outsidePreferenceCount ?? 0);
    return outside ? `${num(outside)} placed outside their districts, flagged` : 'Everyone in a preferred district';
  };
  return (
    <Section
      n={1}
      id="alloc"
      title="Allocation runs"
      tools={
        <>
          <Updated at={runs.at} />
          <button type="button" className="btn" disabled={start.busy} onClick={async () => { await start.run(); runs.reload(); }}>
            {start.busy ? 'Starting…' : list.length ? 'Run again on the same data' : 'Run allocation'}
          </button>
        </>
      }
    >
      <Problem error={start.error} what="The allocation run" />
      {start.result && (
        <p className="small">
          {pick(start.result, 'created') ? 'Run started' : 'A run is already queued or running; showing that one'}: <span className="mono">{runLabel(pick(start.result, 'run'))}</span>.
        </p>
      )}
      <Panel state={runs} what="Allocation runs">
        {() => (
          <Table
            rows={list}
            minWidth={820}
            empty="No allocation has run yet."
            rowKey={(r: any) => String(r.id)}
            columns={[
              { key: 'id', label: 'Run', mono: true, render: (r: any) => <span title={r.id}>{runLabel(r)}</span> },
              { key: 'kind', label: 'Kind', render: (r: any) => (r.kind === 'CENTRE_CANCELLED' ? <>Centre <span className="mono">{r.centreId}</span> cancelled</> : 'Full allocation') },
              { key: 'inputHash', label: 'Input fingerprint', mono: true, render: (r: any) => <span title={r.inputHash ?? ''}>{shortHash(r.inputHash)}</span> },
              { key: 'outputHash', label: 'Output fingerprint', mono: true, render: (r: any) => <span title={r.outputHash ?? ''}>{shortHash(r.outputHash)}</span> },
              { key: 'n', label: 'Candidates', num: true, render: (r: any) => (r.kind === 'CENTRE_CANCELLED' ? `${num(r.changed ?? r.candidates)} moved` : num(r.assigned ?? r.candidates)) },
              { key: 'result', label: 'Result', render: (r: any) => verdict(r, list.indexOf(r)) },
              { key: 'at', label: 'Finished', mono: true, render: (r: any) => dateTime(r.finishedAt ?? r.requestedAt) },
            ]}
          />
        )}
      </Panel>
    </Section>
  );
}

/* ---------- 2. cancel a centre ---------- */

function CancelCentre({ centres, centresState, onDone }: { centres: any[]; centresState: Loaded<any>; onDone: () => void }) {
  const [centreId, setCentreId] = useState('');
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const impact = useLoad(() => (centreId ? api('exam-ops', `/centres/${encodeURIComponent(centreId)}/impact`) : Promise.resolve(null)), [centreId]);
  const cancel = useAction(() => api('exam-ops', `/centres/${encodeURIComponent(centreId)}/cancel`, { body: { reason: reason.trim() } }));
  const open = centres.filter((c) => c.status !== 'CANCELLED');

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!confirming) return setConfirming(true);
    const r = await cancel.run();
    setConfirming(false);
    if (r) onDone();
  };

  return (
    <Section n={2} id="cancel" title="Cancel a centre">
      <div className="row">
        <form className="form col" onSubmit={onSubmit}>
          <Field label="Centre" htmlFor="c-centre">
            <select id="c-centre" value={centreId} onChange={(e) => { setCentreId(e.target.value); setConfirming(false); cancel.reset(); }} disabled={!centresState.data}>
              <option value="">{centresState.data ? 'Choose a centre' : centresState.error ? 'Centres unavailable' : 'Loading centres…'}</option>
              {open.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.id} · {c.name} ({num(c.assigned)} candidates)
                </option>
              ))}
            </select>
          </Field>
          {centresState.error && <Problem error={centresState.error} what="The centre list" />}
          <Field label="Reason (shown to candidates)" htmlFor="c-reason">
            <textarea id="c-reason" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Building declared unsafe by the district administration." required />
          </Field>
          {confirming && (
            <p className="note danger" role="alert">
              This moves every candidate of <span className="mono">{centreId}</span> and replaces their admit cards. Press the button again to confirm.
            </p>
          )}
          <Problem error={cancel.error} what="The cancellation" />
          {cancel.result && (
            <p className="ok-text small">
              Centre cancelled. Reallocation run <span className="mono">{runLabel(pick(cancel.result, 'run'))}</span> is moving its candidates (section 1).
            </p>
          )}
          <div className="actions tight">
            <button type="submit" className="btn danger" disabled={!centreId || reason.trim().length < 3 || cancel.busy}>
              {cancel.busy ? 'Cancelling…' : confirming ? `Confirm: cancel ${centreId}` : 'Cancel centre and move candidates'}
            </button>
            {confirming && (
              <button type="button" className="btn" onClick={() => setConfirming(false)}>
                Back
              </button>
            )}
          </div>
        </form>
        <div className="box col" aria-live="polite">
          <strong>What will happen</strong>
          {!centreId ? (
            <p className="small muted" style={{ paddingTop: 8 }}>Choose a centre to see who moves where before anything changes.</p>
          ) : (
            <Panel state={impact} what="The impact preview">
              {(d) => <Impact d={d} />}
            </Panel>
          )}
        </div>
      </div>
    </Section>
  );
}

function Impact({ d }: { d: any }) {
  if (!d) return null;
  if (d.cancelled) return <p className="small" style={{ paddingTop: 8 }}>Already cancelled on {dateTime(d.cancelledAt)}.</p>;
  const line = (label: string, v: unknown, cls = '') => (
    <div className={`line${cls ? ` ${cls}` : ''}`}>
      <span>{label}</span>
      <span className="mono">{num(v)}</span>
    </div>
  );
  const displaced = Number(d.displaced ?? 0);
  return (
    <>
      {line('Candidates to move', displaced)}
      {d.feasible === false ? (
        <p className="note danger" style={{ margin: '8px 0' }}>
          Not enough free seats to move everyone ({num(d.freeSeats)} free). {d.reason ? humanize(d.reason) : ''}
        </p>
      ) : (
        <>
          {line('Same shift', d.sameShift)}
          {line('Same district', d.sameDistrict)}
          {line('Outside their preferred districts', d.outsidePreference)}
          <div className="line tone-ok strong" style={{ borderBottom: '1.5px solid var(--ink)' }}>
            <span>Anyone else moved</span>
            <span className="mono">{num(d.othersMoved ?? 0)}</span>
          </div>
          {line('New admit cards, on the priority queue', displaced)}
          {line('Old cards that will show as invalid', displaced)}
          {line('Messages, one per candidate', displaced)}
          {arr(d, 'moves').length > 0 && (
            <div style={{ paddingTop: 10 }}>
              <Table
                rows={arr(d, 'moves').slice(0, 12)}
                rowKey={(m: any) => `${m.toCentreId}|${m.shiftId}`}
                columns={[
                  { key: 'toCentreId', label: 'To centre', mono: true, render: (m: any) => <span title={m.toCentreName}>{m.toCentreId}</span> },
                  { key: 'district', label: 'District', render: (m: any) => districtName(m.district) },
                  { key: 'shiftId', label: 'Shift', mono: true },
                  { key: 'count', label: 'Candidates', num: true, render: (m: any) => num(m.count) },
                ]}
              />
            </div>
          )}
          {d.inputHash && <p className="small muted mono" style={{ paddingTop: 6 }}>Same function as the job: input {shortHash(d.inputHash)} → output {shortHash(d.outputHash)}</p>}
        </>
      )}
    </>
  );
}

/* ---------- 3. admit cards ---------- */

function AdmitCardRuns() {
  const runs = usePoll(() => api('admit-cards', '/runs'), 5000);
  const list: any[] = arr(runs.data, 'runs');
  const latestId = list[0]?.id as string | undefined;
  const summary = usePoll(() => (latestId ? api('admit-cards', `/runs/${encodeURIComponent(latestId)}`) : Promise.resolve(null)), 3000, [latestId]);
  const queues = usePoll(() => api('ops', '/queues'), 5000);
  const start = useAction(() => api('admit-cards', '/runs', { body: {} }));
  const q = (name: string) => arr(queues.data, 'queues').find((x: any) => x.name === name);
  const bulk = q('admit-card.bulk');
  const urgent = q('admit-card.urgent');
  const sm: any = summary.data ?? list[0];
  const done = pick(sm, 'counts.done', 'done');
  const total = pick(sm, 'counts.total', 'total');
  const gaps = pick(sm, 'gaps');
  const dupes = pick(sm, 'duplicates');
  return (
    <Section
      n={3}
      id="cards"
      title={<>Admit card generation{latestId ? <> · run <span className="mono">{shortHash(latestId)}</span></> : null}</>}
      tools={
        <>
          {sm && total != null && (
            <span className="mono small">
              {num(done)} of {num(total)} ({pct(done, total).toFixed(1)}%)
            </span>
          )}
          <button type="button" className="btn" disabled={start.busy} onClick={async () => { await start.run(); runs.reload(); }}>
            {start.busy ? 'Starting…' : 'Start a run'}
          </button>
        </>
      }
    >
      <Problem error={start.error} what="The admit-card run" />
      <Panel state={runs} what="Admit-card runs">
        {() =>
          !sm ? (
            <p className="muted small">No admit-card run yet. Start one after allocation: it makes a card for everyone with a seat and no current card.</p>
          ) : (
            <>
              <Progress value={pct(done, total)} label="Admit cards generated" />
              <Kpis
                thin
                items={[
                  { label: 'Status', value: <StatusStamp status={pick(sm, 'status')} /> },
                  { label: 'Workers', value: bulk ? num(bulk.workers) : '—' },
                  { label: 'Bulk chunks waiting', value: num(pick(sm, 'counts.pendingChunks') ?? (bulk ? Number(bulk.waiting ?? 0) : null)) },
                  { label: 'Priority waiting', value: urgent ? num(Number(urgent.waiting ?? 0) + Number(urgent.prioritized ?? 0)) : '—' },
                  { label: 'Failed jobs', value: bulk ? num(bulk.failed) : '—', tone: bulk && Number(bulk.failed) > 0 ? 'danger' : undefined },
                  { label: 'Gaps · duplicates', value: `${num(gaps)} · ${num(dupes)}`, tone: gaps === 0 && dupes === 0 ? 'ok' : gaps || dupes ? 'danger' : undefined },
                ]}
              />
              {pick(sm, 'counts.cardsPrinted') != null && (
                <p className="small muted">
                  <span className="mono">{num(pick(sm, 'counts.cardsPrinted'))}</span> PDFs printed by this run. A gap is a finished task with no current card; a duplicate is a version printed twice. Both must stay at 0, even when a worker is killed.
                </p>
              )}
              {list.length > 1 && (
                <Table
                  rows={list.slice(0, 8)}
                  rowKey={(r: any) => String(r.id)}
                  columns={[
                    { key: 'id', label: 'Run', mono: true, render: (r: any) => shortHash(r.id) },
                    { key: 'progress', label: 'Cards', num: true, render: (r: any) => `${num(r.done)} / ${num(r.total)}` },
                    { key: 'chunks', label: 'Chunks', num: true, render: (r: any) => num(r.chunks) },
                    { key: 'status', label: 'Status', render: (r: any) => <StatusStamp status={r.status} /> },
                    { key: 'createdAt', label: 'Started', mono: true, render: (r: any) => dateTime(r.createdAt) },
                  ]}
                />
              )}
            </>
          )
        }
      </Panel>
    </Section>
  );
}

/* ---------- 4. publication ---------- */

function Publication() {
  const pre = usePoll(() => api('scoring', '/publication/preconditions'), 10000);
  const attendance = usePoll(() => api('exam-ops', '/attendance/status'), 15000);
  const clock = useLoad(() => api('ops', '/clock', { token: null }));
  const [when, setWhen] = useState('');
  // Default: the next full hour on the shared system clock (falls back to this device's clock).
  useEffect(() => {
    if (when) return;
    const base = clock.data ? new Date((clock.data as any).now) : clock.error ? new Date() : null;
    if (!base) return;
    const d = new Date(base.getTime() + 60 * 60 * 1000);
    d.setMinutes(0, 0, 0);
    setWhen(toLocalInput(d));
  }, [clock.data, clock.error, when]);
  const [reason, setReason] = useState('');
  const schedule = useAction(() => api('scoring', '/revisions', { body: { visibleFrom: new Date(when).toISOString(), reason: reason.trim() || 'First publication' } }));
  const checks: any[] = arr(pre.data, 'checks');
  const att: any = attendance.data;
  const sentIso = (() => {
    const d = new Date(when);
    return Number.isNaN(d.getTime()) ? '—' : d.toISOString();
  })();
  const rev = pick(schedule.result, 'revision');

  return (
    <Section n={4} id="publish" title="Publish results" tools={pre.data ? (pre.data.ok ? <Stamp tone="ok">Ready to publish</Stamp> : <Stamp tone="warn">Not ready</Stamp>) : undefined}>
      <div className="row">
        <form
          className="form col"
          onSubmit={(e) => {
            e.preventDefault();
            schedule.run();
          }}
        >
          <Field label="Results go live at" htmlFor="golive" hint={`Your device's time zone. Sent as ${sentIso}`}>
            <input id="golive" type="datetime-local" className="mono" value={when} onChange={(e) => setWhen(e.target.value)} required />
          </Field>
          <Field label="Reason (shown with the revision)" htmlFor="pub-reason" hint="Leave empty for the first publication">
            <input id="pub-reason" type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Shift 2 normalisation corrected" />
          </Field>
          <Problem error={schedule.error} what="The publication" />
          {rev && (
            <p className="boxed tone-ok">
              Revision <span className="mono">{rev.revisionNo}</span> {String(rev.status ?? 'armed').toLowerCase()} for <span className="mono">{dateTime(rev.visibleFrom)} IST</span>, <span className="mono">{num(rev.count)}</span> results.
            </p>
          )}
          <div className="actions">
            <button type="submit" className="btn primary" disabled={schedule.busy || !when}>
              {schedule.busy ? 'Checking and scheduling…' : 'Schedule publication'}
            </button>
          </div>
        </form>
        <div className="col-2 stack">
          <Panel state={pre} what="The publication checks">
            {() => (
              <ul className="ruled checks">
                {checks.map((c: any) => (
                  <li key={c.id}>
                    {c.ok ? <Tick size={18} label="Holds" /> : <Pending size={18} label="Not yet" />}
                    <span>
                      {c.name} <span className="mono small muted">({c.detail})</span>
                    </span>
                  </li>
                ))}
                {att && (
                  <li>
                    {Number(att.pending) === 0 ? <Tick size={18} label="Holds" /> : <Pending size={18} label="Not yet" />}
                    <span>
                      Attendance received from <span className="mono">{num(att.reported)}</span> of <span className="mono">{num(att.total)}</span> centre-shifts <span className="small muted">(shown for information)</span>
                    </span>
                  </li>
                )}
              </ul>
            )}
          </Panel>
        </div>
      </div>
      <p className="small muted" style={{ borderTop: '1px solid var(--rule)', paddingTop: 12 }}>
        These checks run again every second until the go-live minute. If any fails, the revision is disarmed, nothing is published and you are alerted. Nobody, staff included, can see results before then.
      </p>
    </Section>
  );
}

/* ---------- 5. normalisation ---------- */

function Normalisation() {
  const session = useSession();
  const list = useLoad(() => api('scoring', '/normalisations'));
  const compute = useAction(async () => {
    const r = await api('scoring', '/normalisations', { body: {} });
    list.reload();
    return r;
  });
  const [revisionNo, setRevisionNo] = useState('1');
  const merit = useAction(() => api('scoring', '/merit/rebuild', { body: { revisionNo: Number(revisionNo) } }));
  const latest: any = arr(list.data, 'normalisations')[0];
  const perShift = Object.entries((latest?.params?.perShift ?? {}) as Record<string, any>);
  return (
    <Section n={5} id="norm" title="Normalisation" tools={latest ? <span className="mono small">v{latest.version} · {num(latest.sheetCount)} sheets</span> : undefined}>
      <div className="row">
        <div className="col stack">
          <p className="small">Computes each shift's mean and SD from every scored sheet on the final keys. Waits until no sheet is under review. Computing twice on the same scores returns the same version.</p>
          <div className="actions">
            <button type="button" className="btn" disabled={compute.busy} onClick={() => compute.run()}>
              {compute.busy ? 'Computing…' : 'Compute normalisation'}
            </button>
            {compute.result && <span className="small">{pick(compute.result, 'created') ? 'New version computed.' : 'Scores unchanged: same version.'}</span>}
          </div>
          <Problem error={compute.error} what="Normalisation" />
        </div>
        <div className="col-2">
          <Panel state={list} what="Normalisations">
            {() =>
              !latest ? (
                <p className="small muted">Not computed yet.</p>
              ) : (
                <Table
                  rows={[...perShift.map(([shiftId, st]) => ({ shiftId, ...st })), { shiftId: 'All shifts', ...(latest.params?.overall ?? {}) }]}
                  rowKey={(r: any) => r.shiftId}
                  columns={[
                    { key: 'shiftId', label: 'Shift', mono: true },
                    { key: 'mean', label: 'Mean', num: true, render: (r: any) => dec(r.mean) },
                    { key: 'sd', label: 'SD', num: true, render: (r: any) => <>{dec(r.sd)}{latest.overrides?.[r.shiftId] != null ? <span className="tone-warn"> (override {dec(latest.overrides[r.shiftId])})</span> : null}</> },
                    { key: 'n', label: 'Sheets', num: true, render: (r: any) => num(r.n) },
                  ]}
                />
              )
            }
          </Panel>
        </div>
      </div>
      {session?.role === 'ops' && (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            merit.run();
          }}
        >
          <Field label="Rebuild merit list of revision (ops)" htmlFor="m-rev">
            <input id="m-rev" type="number" min={1} className="mono" value={revisionNo} onChange={(e) => setRevisionNo(e.target.value)} />
          </Field>
          <button type="submit" className="btn" disabled={merit.busy || !revisionNo}>
            {merit.busy ? 'Rebuilding…' : 'Rebuild and compare hash'}
          </button>
          <Problem error={merit.error} what="The merit rebuild" />
          {merit.result !== undefined && <Data value={merit.result} />}
        </form>
      )}
    </Section>
  );
}

/* ---------- 6. vacancies ---------- */

function Vacancies() {
  const current = useLoad(() => api('scoring', '/vacancies'));
  const [values, setValues] = useState<Record<string, string>>({});
  useEffect(() => {
    const v = (current.data as any)?.vacancies;
    if (v && typeof v === 'object') setValues(Object.fromEntries(Object.entries(v).map(([k, n]) => [k, String(n)])));
  }, [current.data]);
  const save = useAction(async () => {
    const body: Record<string, number> = {};
    for (const [k, v] of Object.entries(values)) if (v !== '' && Number.isFinite(Number(v))) body[k] = Math.max(0, Math.floor(Number(v)));
    const r = await api('scoring', '/vacancies', { method: 'PUT', body });
    current.reload();
    return r;
  });
  const filled = Object.values(values).filter((v) => v !== '').length;
  const totalSeats = Object.values(values).reduce((s, v) => s + (Number(v) || 0), 0);
  return (
    <Section n={6} id="vacancies" title="Vacancies per department" tools={<span className="small muted">{filled} of {departments.length} set · <span className="mono">{num(totalSeats)}</span> posts</span>}>
      {current.error && <Problem error={current.error} what="Current vacancies" />}
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          save.run();
        }}
      >
        <details>
          <summary style={{ minHeight: 44, display: 'flex', alignItems: 'center', cursor: 'pointer', fontWeight: 600 }}>Edit vacancies for {departments.length} departments</summary>
          <div className="actions tight" style={{ margin: '8px 0 12px' }}>
            <button type="button" className="btn sm" onClick={() => setValues(Object.fromEntries(departments.map((d) => [d.id, '25'])))}>
              Fill 25 each (demo)
            </button>
          </div>
          <div className="form-grid">
            {departments.map((d) => (
              <Field key={d.id} label={<><span className="mono">{d.id}</span> {d.name.replace(/ Department$/, '')}</>} htmlFor={`v-${d.id}`}>
                <input id={`v-${d.id}`} type="number" min={0} className="mono" value={values[d.id] ?? ''} onChange={(e) => setValues({ ...values, [d.id]: e.target.value })} />
              </Field>
            ))}
          </div>
        </details>
        <Problem error={save.error} what="The vacancies" />
        {save.result !== undefined && !save.error && <p className="ok-text small">Vacancies saved. They apply to the next revision you schedule.</p>}
        <div className="actions">
          <button type="submit" className="btn primary" disabled={save.busy || filled === 0}>
            {save.busy ? 'Saving…' : 'Save vacancies'}
          </button>
        </div>
      </form>
    </Section>
  );
}

/* ---------- 7. revisions (staged, armed, disarmed, published) ---------- */

function Revisions() {
  const revs = usePoll(() => api('scoring', '/revisions'), 10000);
  return (
    <Section n={7} id="revisions" title="Revisions" tools={<Updated at={revs.at} />}>
      <Panel state={revs} what="Revisions">
        {(d) => (
          <Table
            rows={arr(d, 'revisions')}
            minWidth={760}
            empty="Nothing scheduled yet."
            rowKey={(r: any) => String(r.revisionNo)}
            columns={[
              { key: 'revisionNo', label: 'Revision', mono: true },
              { key: 'visibleFrom', label: 'Visible from', mono: true, render: (r: any) => dateTime(r.visibleFrom) },
              { key: 'status', label: 'Status', render: (r: any) => <StatusStamp status={r.status} /> },
              { key: 'reason', label: 'Reason', render: (r: any) => <>{r.reason}{r.disarmReason ? <span className="small tone-danger"> · disarmed: {r.disarmReason}</span> : null}</> },
              { key: 'count', label: 'Results', num: true, render: (r: any) => num(r.count) },
              { key: 'meritHash', label: 'Merit hash', mono: true, render: (r: any) => <span title={r.meritHash}>{shortHash(r.meritHash)}</span> },
            ]}
          />
        )}
      </Panel>
    </Section>
  );
}
