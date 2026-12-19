import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, useSession } from '../../api';
import { useAction, useLoad, usePoll, type Loaded } from '../../hooks';
import { arr, dateTime, dec, humanize, num, pct, pick, shortHash, toLocalInput } from '../../fmt';
import { departments, districtName } from '../../reference';
import { Cross, Data, Field, Icon, Kpis, PageHead, Panel, Problem, Progress, Section, Stamp, StatusBoard, StatusStamp, Table, Tick, Updated, type BoardRow } from '../../ui';

const runLabel = (r: any) => shortHash(pick(r, 'id'));
const base = '/staff/controller';

function Page({ title, meta, right, children }: { title: string; meta: string; right?: ReactNode; children: ReactNode }) {
  return (
    <main id="main" className="page">
      <PageHead title={title} meta={meta} right={right} />
      {children}
    </main>
  );
}

const overCapacityOf = (centreList: any[]) => centreList.reduce((n, c) => n + Object.values((c?.shifts ?? {}) as Record<string, any>).filter((x) => Number(x?.assigned) > Number(x?.seats)).length, 0);

/* ---------- overview: the figures, and one line per area ---------- */

export function ControllerOverview() {
  const stats = usePoll(() => api('exam-ops', '/stats'), 10000);
  const centres = useLoad(() => api('exam-ops', '/centres'));
  const allocRuns = usePoll(() => api('exam-ops', '/allocation/runs'), 15000);
  const cardRuns = usePoll(() => api('admit-cards', '/runs'), 15000);
  const pre = usePoll(() => api('scoring', '/publication/preconditions'), 15000);
  const norms = useLoad(() => api('scoring', '/normalisations'));
  const vacancies = useLoad(() => api('scoring', '/vacancies'));
  const revs = usePoll(() => api('scoring', '/revisions'), 15000);
  const s: any = stats.data;
  const centreList: any[] = arr(centres.data, 'centres');
  const overCapacity = overCapacityOf(centreList);

  const unavailable = (st: Loaded<any>) => (st.data === undefined ? (st.error ? 'Not available right now' : 'Loading…') : null);

  const alloc: any = arr(allocRuns.data, 'runs')[0];
  const card: any = arr(cardRuns.data, 'runs')[0];
  const checks: any[] = arr(pre.data, 'checks');
  const norm: any = arr(norms.data, 'normalisations')[0];
  const vac = (vacancies.data as any)?.vacancies as Record<string, number> | undefined;
  const vacSet = vac ? Object.keys(vac).length : 0;
  const vacPosts = vac ? Object.values(vac).reduce((t, n) => t + (Number(n) || 0), 0) : 0;
  const rev: any = arr(revs.data, 'revisions')[0];
  const cancelled = centreList.filter((c) => c.status === 'CANCELLED').length;

  const rows: BoardRow[] = [
    {
      to: `${base}/allocation`,
      icon: 'seat',
      title: 'Allocation',
      detail: unavailable(allocRuns) ?? (alloc ? <>Last run <span className="mono">{runLabel(alloc)}</span>, {alloc.kind === 'CENTRE_CANCELLED' ? 'centre cancelled' : 'full allocation'}, {dateTime(alloc.finishedAt ?? alloc.requestedAt)}</> : 'No allocation has run yet'),
      status: alloc ? <StatusStamp status={alloc.status} /> : undefined,
    },
    {
      to: `${base}/centres`,
      icon: 'landmark',
      title: 'Centres',
      detail: unavailable(centres) ?? `${num(centreList.length - cancelled)} open, ${num(cancelled)} cancelled`,
      status: centres.data ? overCapacity === 0 ? <Stamp tone="ok" small>Within capacity</Stamp> : <Stamp tone="danger" small>{num(overCapacity)} over capacity</Stamp> : undefined,
    },
    {
      to: `${base}/admit-cards`,
      icon: 'card',
      title: 'Admit cards',
      detail: unavailable(cardRuns) ?? (card ? <>Run <span className="mono">{shortHash(card.id)}</span>: {Number(card.total) === 0 && card.status === 'COMPLETED' ? 'nothing to print, every seated candidate already had a current card' : <>{num(card.done)} of {num(card.total)} cards</>}</> : 'No admit-card run yet'),
      status: card ? <StatusStamp status={card.status} /> : undefined,
    },
    {
      to: `${base}/publication`,
      icon: 'send',
      title: 'Publication',
      detail: unavailable(pre) ?? `${num(checks.filter((c) => c.ok).length)} of ${num(checks.length)} checks hold`,
      status: pre.data ? (pre.data as any).ok ? <Stamp tone="ok" small>Ready to publish</Stamp> : <Stamp tone="warn" small>Not ready</Stamp> : undefined,
    },
    {
      to: `${base}/normalisation`,
      icon: 'sliders',
      title: 'Normalisation',
      detail: unavailable(norms) ?? (norm ? `Version ${norm.version}, from ${num(norm.sheetCount)} sheets` : 'Not computed yet'),
      status: norm ? <span className="chip">v{norm.version}</span> : undefined,
    },
    {
      to: `${base}/vacancies`,
      icon: 'users',
      title: 'Vacancies',
      detail: unavailable(vacancies) ?? `${vacSet} of ${departments.length} departments set, ${num(vacPosts)} posts`,
      status: vacancies.data ? vacSet === departments.length ? <Stamp tone="ok" small>All set</Stamp> : <Stamp tone="warn" small>{departments.length - vacSet} to set</Stamp> : undefined,
    },
    {
      to: `${base}/revisions`,
      icon: 'list',
      title: 'Revisions',
      detail: unavailable(revs) ?? (rev ? <>Revision <span className="mono">{rev.revisionNo}</span>, visible from {dateTime(rev.visibleFrom)}</> : 'Nothing scheduled yet'),
      status: rev ? <StatusStamp status={rev.status} /> : undefined,
    },
  ];

  return (
    <Page title="Controller of examinations" meta="Seat allocation, centres, admit cards and the publication of results." right={<Updated at={stats.at} />}>
      <Kpis
        items={[
          { label: 'Confirmed candidates', value: num(pick(s, 'candidates')), icon: 'users', sub: 'Fee paid or waived' },
          { label: 'Seats in use', value: num(pick(s, 'seated')), of: s ? num(pick(s, 'seats')) : undefined, icon: 'seat', sub: s ? `${pct(pick(s, 'seated'), pick(s, 'seats')).toFixed(1)}% of capacity` : undefined },
          { label: 'Centre-shifts over capacity', value: centres.data ? num(overCapacity) : '—', tone: centres.data && overCapacity === 0 ? 'ok' : centres.data ? 'danger' : undefined, icon: 'alert', sub: centres.data ? (overCapacity === 0 ? 'Every room within its seats' : 'Needs attention') : undefined },
          { label: 'Accessibility needs met', value: num(pick(s, 'accessibilityMet')), of: s ? num(pick(s, 'accessibilityNeeded')) : undefined, icon: 'access', sub: 'Ground floor and scribe' },
          { label: 'Centres open', value: num(pick(s, 'centres')), of: s && pick(s, 'cancelledCentres') ? `${num(Number(s.centres) + Number(s.cancelledCentres))}` : undefined, icon: 'landmark', sub: s && pick(s, 'cancelledCentres') ? `${num(pick(s, 'cancelledCentres'))} cancelled` : 'None cancelled' },
        ]}
      />
      {stats.error && !stats.data && <Problem error={stats.error} what="The overview figures" />}
      <StatusBoard title="Every area at a glance" rows={rows} />
    </Page>
  );
}

/* ---------- one page per area ---------- */

export function ControllerAllocation() {
  const runs = usePoll(() => api('exam-ops', '/allocation/runs'), 5000);
  return (
    <Page title="Allocation" meta="Each run seats every confirmed candidate. Running again on the same data must give exactly the same seats.">
      <AllocationRuns runs={runs} />
    </Page>
  );
}

export function ControllerCentres() {
  const centres = useLoad(() => api('exam-ops', '/centres'));
  return (
    <Page title="Centres" meta="Cancel a centre and move only its candidates. See who moves where before anything changes.">
      <CancelCentre centres={arr(centres.data, 'centres')} centresState={centres} onDone={() => centres.reload()} />
    </Page>
  );
}

export function ControllerAdmitCards() {
  return (
    <Page title="Admit cards" meta="Generate a card for everyone with a seat. Progress updates live while the run works.">
      <AdmitCardRuns />
    </Page>
  );
}

export function ControllerPublication() {
  return (
    <Page title="Publication" meta="Schedule the minute results go live. Every check below must still hold at that minute.">
      <Publication />
    </Page>
  );
}

export function ControllerNormalisation() {
  return (
    <Page title="Normalisation" meta="Per-shift mean and SD used to put every shift on the same scale.">
      <Normalisation />
    </Page>
  );
}

export function ControllerVacancies() {
  return (
    <Page title="Vacancies" meta="Posts per department. They decide who is selected in the next revision you schedule.">
      <Vacancies />
    </Page>
  );
}

export function ControllerRevisions() {
  return (
    <Page title="Revisions" meta="Every result revision: staged, armed, disarmed or published.">
      <Revisions />
    </Page>
  );
}

/* ---------- 1. allocation ---------- */

function AllocationRuns({ runs }: { runs: Loaded<any> }) {
  const start = useAction(() => api('exam-ops', '/allocation/runs', { body: {} }));
  const list: any[] = arr(runs.data, 'runs');
  // A re-run on the same input must give the same output: compare with the previous FULL run on that input.
  const verdict = (r: any, i: number) => {
    const st = String(r.status ?? '');
    if (st === 'FAILED') return <Stamp tone="danger" small>{r.failureReason ?? 'Failed'}</Stamp>;
    if (st !== 'COMPLETED') return <StatusStamp status={st} />;
    if (r.kind === 'CENTRE_CANCELLED') return <Stamp tone="ok" small>Nobody else moved</Stamp>;
    const earlier = list.slice(i + 1).find((x) => x.kind === 'FULL' && x.status === 'COMPLETED' && x.inputHash === r.inputHash);
    if (earlier) {
      return earlier.outputHash === r.outputHash ? <Stamp tone="ok" small>Identical to {runLabel(earlier)}</Stamp> : <Stamp tone="danger" small>Differs from {runLabel(earlier)}</Stamp>;
    }
    const outside = Number(r.outsidePreferenceCount ?? 0);
    return outside ? <Stamp tone="warn" small>{num(outside)} outside their districts, flagged</Stamp> : <Stamp tone="ok" small>Everyone in a preferred district</Stamp>;
  };
  return (
    <Section
      id="alloc"
      icon="seat"
      title="Allocation runs"
      tools={
        <>
          <Updated at={runs.at} />
          <button type="button" className="btn" disabled={start.busy} onClick={async () => { await start.run(); runs.reload(); }}>
            <Icon name="refresh" size={17} />
            {start.busy ? 'Starting…' : list.length ? 'Run again on the same data' : 'Run allocation'}
          </button>
        </>
      }
    >
      <Problem error={start.error} what="The allocation run" />
      {start.result && (
        <p className="note info">
          {pick(start.result, 'created') ? 'Run started' : 'A run is already queued or running; showing that one'}: <span className="chip">{runLabel(pick(start.result, 'run'))}</span>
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
    <Section id="cancel" title="Cancel a centre" icon="landmark">
      <div className="grid-main even">
        <form className="form" onSubmit={onSubmit}>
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
              Centre cancelled. Reallocation run <span className="mono">{runLabel(pick(cancel.result, 'run'))}</span> is moving its candidates: follow it on <Link to={`${base}/allocation`}>Allocation</Link>.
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
        <div className="box" aria-live="polite">
          <strong>What will happen</strong>
          {!centreId ? (
            <p className="small muted" style={{ paddingTop: 10 }}>Choose a centre to see who moves where before anything changes.</p>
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
          <div className="line key tone-ok">
            <span>Anyone else moved</span>
            <span className="mono">{num(d.othersMoved ?? 0)}</span>
          </div>
          {line('New admit cards, on the priority queue', displaced)}
          {line('Old cards that will show as invalid', displaced)}
          {line('Messages, one per candidate', displaced)}
          {arr(d, 'moves').length > 0 && (
            <div style={{ paddingTop: 12 }}>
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
      id="cards"
      icon="card"
      title={<>Admit card generation{latestId ? <> <span className="chip" style={{ marginLeft: 6, verticalAlign: 'middle' }}>run {shortHash(latestId)}</span></> : null}</>}
      tools={
        <>
          {sm && total != null && (
            <span className="small tnum strong">
              {Number(total) === 0 && pick(sm, 'status') === 'COMPLETED' ? 'Nothing to print: every seated candidate already had a current card' : <>{num(done)} of {num(total)} ({pct(done, total).toFixed(1)}%)</>}
            </span>
          )}
          <button type="button" className="btn" disabled={start.busy} onClick={async () => { await start.run(); runs.reload(); }}>
            <Icon name="send" size={17} />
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
              <Progress value={Number(total) === 0 && pick(sm, 'status') === 'COMPLETED' ? 100 : pct(done, total)} label="Admit cards generated" />
              <Kpis
                thin
                items={[
                  { label: 'Status', value: <StatusStamp status={pick(sm, 'status')} /> },
                  { label: 'Workers', value: bulk ? num(bulk.workers) : '—' },
                  { label: 'Bulk chunks waiting', value: num(pick(sm, 'counts.pendingChunks') ?? (bulk ? Number(bulk.waiting ?? 0) : null)) },
                  { label: 'Priority waiting', value: urgent ? num(Number(urgent.waiting ?? 0) + Number(urgent.prioritized ?? 0)) : '—' },
                  { label: 'Failed jobs', value: bulk ? num(bulk.failed) : '—', tone: bulk && Number(bulk.failed) > 0 ? 'danger' : undefined },
                  { label: 'Gaps / duplicates', value: `${num(gaps)} / ${num(dupes)}`, tone: gaps === 0 && dupes === 0 ? 'ok' : gaps || dupes ? 'danger' : undefined },
                ]}
              />
              {pick(sm, 'counts.cardsPrinted') != null && (
                <p className="small muted">
                  <strong className="tnum" style={{ color: 'var(--ink)' }}>{num(pick(sm, 'counts.cardsPrinted'))}</strong> PDFs printed by this run. A gap is a finished task with no current card; a duplicate is a version printed twice. Both must stay at 0, even when a worker is killed.
                </p>
              )}
              {list.length > 1 && (
                <Table
                  caption="Recent admit-card runs"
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
    <Section id="publish" icon="send" title="Publish results" tools={pre.data ? (pre.data.ok ? <Stamp tone="ok">Ready to publish</Stamp> : <Stamp tone="warn">Not ready</Stamp>) : undefined}>
      <div className="grid-main wide-right">
        <form
          className="form"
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
        <div className="box">
          <strong>Checks before the go-live minute</strong>
          <Panel state={pre} what="The publication checks">
            {() => (
              <ul className="ruled checks">
                {checks.map((c: any) => (
                  <li key={c.id}>
                    {c.ok ? <Tick size={18} label="Holds" /> : <Cross size={18} label="Not yet" />}
                    <span className="stack" style={{ gap: 0 }}>
                      <span>{c.name}</span>
                      {c.detail != null && <span className="mono small muted">{String(c.detail)}</span>}
                    </span>
                  </li>
                ))}
                {att && (
                  <li>
                    {Number(att.pending) === 0 ? <Tick size={18} label="Holds" /> : <Cross size={18} label="Not yet" />}
                    <span className="stack" style={{ gap: 0 }}>
                      <span>
                        Attendance received from <strong className="tnum">{num(att.reported)}</strong> of <strong className="tnum">{num(att.total)}</strong> centre-shifts
                      </span>
                      <span className="small muted">Shown for information</span>
                    </span>
                  </li>
                )}
              </ul>
            )}
          </Panel>
        </div>
      </div>
      <p className="card-foot small muted">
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
    <Section id="norm" icon="sliders" title="Shift statistics" tools={latest ? <><span className="chip">v{latest.version}</span><span className="small muted tnum">{num(latest.sheetCount)} sheets</span></> : undefined}>
      <div className="grid-main wide-right">
        <div className="stack">
          <p className="small">Computes each shift's mean and SD from every scored sheet on the final keys. Waits until no sheet is under review. Computing twice on the same scores returns the same version.</p>
          <div className="actions">
            <button type="button" className="btn" disabled={compute.busy} onClick={() => compute.run()}>
              {compute.busy ? 'Computing…' : 'Compute normalisation'}
            </button>
            {compute.result && <span className="small">{pick(compute.result, 'created') ? 'New version computed.' : 'Scores unchanged: same version.'}</span>}
          </div>
          <Problem error={compute.error} what="Normalisation" />
        </div>
        <div>
          <Panel state={list} what="Normalisations">
            {() =>
              !latest ? (
                <p className="small muted">Not computed yet.</p>
              ) : (
                <Table
                  caption="Mean and SD per shift"
                  rows={[...perShift.map(([shiftId, st]) => ({ shiftId, ...st })), { shiftId: 'All shifts', ...(latest.params?.overall ?? {}) }]}
                  rowKey={(r: any) => r.shiftId}
                  columns={[
                    { key: 'shiftId', label: 'Shift', mono: true },
                    { key: 'mean', label: 'Mean', num: true, render: (r: any) => dec(r.mean) },
                    { key: 'sd', label: 'SD', num: true, render: (r: any) => <>{dec(r.sd)}{latest.overrides?.[r.shiftId] != null ? <> <Stamp tone="warn" small>override {dec(latest.overrides[r.shiftId])}</Stamp></> : null}</> },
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
    <Section id="vacancies" icon="users" title="Vacancies per department" tools={<span className="small muted">{filled} of {departments.length} set, <strong className="tnum" style={{ color: 'var(--ink)' }}>{num(totalSeats)}</strong> posts</span>}>
      {current.error && <Problem error={current.error} what="Current vacancies" />}
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          save.run();
        }}
      >
        <details>
          <summary className="summary-btn">
            <Icon name="chevron" size={18} />
            Edit vacancies for {departments.length} departments
          </summary>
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
    <Section id="revisions" icon="list" title="All revisions" tools={<Updated at={revs.at} />}>
      <Panel state={revs} what="Revisions">
        {(d) => (
          <Table
            rows={arr(d, 'revisions')}
            minWidth={760}
            empty="Nothing scheduled yet."
            rowKey={(r: any) => String(r.revisionNo)}
            columns={[
              { key: 'revisionNo', label: 'Revision', mono: true },
              { key: 'visibleFrom', label: 'Visible from', render: (r: any) => <span className="nowrap">{dateTime(r.visibleFrom)}</span> },
              { key: 'status', label: 'Status', render: (r: any) => <StatusStamp status={r.status} /> },
              { key: 'reason', label: 'Reason', render: (r: any) => <>{r.reason}{r.disarmReason ? <span className="small tone-danger"> Disarmed: {r.disarmReason}</span> : null}</> },
              { key: 'count', label: 'Results', num: true, render: (r: any) => num(r.count) },
              { key: 'meritHash', label: 'Merit hash', mono: true, render: (r: any) => <span title={r.meritHash}>{shortHash(r.meritHash)}</span> },
            ]}
          />
        )}
      </Panel>
    </Section>
  );
}
