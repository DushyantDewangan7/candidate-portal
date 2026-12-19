import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, lastFailedTraceId } from '../../api';
import { useAction, usePoll, useTick, type Loaded } from '../../hooks';
import { arr, clockTime, dateOnly, dateTime, duration, humanize, num, pick, toLocalInput } from '../../fmt';
import { Field, Icon, PageHead, Panel, Problem, Section, Stamp, StatusBoard, SummaryCard, Table, Updated, type BoardRow, type Tone } from '../../ui';

const base = '/staff/ops';

function Page({ title, meta, children }: { title: string; meta: string; children: ReactNode }) {
  return (
    <main id="main" className="page">
      <PageHead title={title} meta={meta} />
      {children}
    </main>
  );
}

/** What the shared clock reads now (ticking locally between polls), and a line on its state. */
function clockReading(clock: Loaded<any>) {
  const c: any = clock.data;
  const frozen = c?.frozenAt != null;
  const nowMs = c ? (frozen ? Number(c.frozenAt) : new Date(c.now).getTime() + (Date.now() - (clock.at ?? Date.now()))) : null;
  const offset = Number(c?.offsetMs ?? 0);
  const state = !c ? '' : frozen ? `Frozen. Every service sees this exact instant.` : Math.abs(offset) < 2000 ? 'Running on real time.' : `Running, ${duration(offset)} ${offset > 0 ? 'ahead of' : 'behind'} real time.`;
  const stamp = c ? (frozen ? <Stamp tone="warn">Frozen</Stamp> : Math.abs(offset) < 2000 ? <Stamp tone="ok">Real time</Stamp> : <Stamp tone="info">Shifted</Stamp>) : undefined;
  return { c, frozen, nowMs, state, stamp };
}

/** Every invariant result, flattened across services. */
function invariantResults(d: any) {
  const services: any[] = arr(d, 'services');
  const all = services.flatMap((s) => arr(s, 'results').map((r: any) => ({ ...r, service: s.service, unreachable: s.unreachable })));
  return { all, failing: all.filter((r) => r.ok === false) };
}

/* ---------- overview: clock, and one line per area ---------- */

export function OpsOverview() {
  const clock = usePoll(() => api('ops', '/clock', { token: null }), 5000);
  useTick(1000);
  const inv = usePoll(() => api('ops', '/invariants'), 15000);
  const alerts = usePoll(() => api('ops', '/alerts'), 10000);
  const queues = usePoll(() => api('ops', '/queues'), 10000);
  const faults = usePoll(() => api('ops', '/faults'), 15000);
  const { nowMs, state, stamp } = clockReading(clock);
  const { all, failing } = invariantResults(inv.data);
  const alertList: any[] = arr(alerts.data, 'alerts');
  const queueList: any[] = arr(queues.data, 'queues');
  const dead = queueList.reduce((n, q) => n + Number(q.failed ?? 0), 0);
  const working = queueList.filter((q) => Number(q.active) > 0 || Number(q.waiting) > 0 || Number(q.prioritized) > 0).length;
  const paused = queueList.filter((q) => Number(q.paused) > 0).length;
  const faultMap: Record<string, Record<string, unknown>> = (faults.data as any)?.faults ?? {};
  const faultsOn = Object.values(faultMap).reduce((n, v) => n + Object.keys(v ?? {}).length, 0);
  const unavailable = (st: Loaded<any>) => (st.data === undefined ? (st.error ? 'Not available right now' : 'Loading…') : null);

  const rows: BoardRow[] = [
    {
      to: `${base}/invariants`,
      icon: 'shield',
      title: 'Invariants',
      tone: inv.data && failing.length ? 'danger' : undefined,
      detail: unavailable(inv) ?? `${num(all.length - failing.length)} of ${num(all.length)} checks hold${(inv.data as any)?.checkedAt ? `, checked ${clockTime((inv.data as any).checkedAt)}` : ''}`,
      status: inv.data ? failing.length ? <Stamp tone="danger" small>{failing.length} failing</Stamp> : <Stamp tone="ok" small>All hold</Stamp> : undefined,
    },
    {
      to: `${base}/alerts`,
      icon: 'alert',
      title: 'Alerts',
      tone: alertList.length ? 'warn' : undefined,
      detail: unavailable(alerts) ?? (alertList.length ? `Latest ${clockTime(pick(alertList[0], 'at'))}: ${pick(alertList[0], 'message') ?? humanize(pick(alertList[0], 'kind'))}` : 'No alerts'),
      status: alerts.data ? <Stamp tone={alertList.length ? 'warn' : 'ok'} small>{num(alertList.length)} {alertList.length === 1 ? 'alert' : 'alerts'}</Stamp> : undefined,
    },
    {
      to: `${base}/queues`,
      icon: 'layers',
      title: 'Queues',
      detail: unavailable(queues) ?? `${num(queueList.length)} queues, ${num(working)} working${paused ? `, ${num(paused)} paused` : ''}`,
      status: queues.data ? paused ? <Stamp tone="warn" small>Paused</Stamp> : working ? <Stamp tone="info" small>Working</Stamp> : <Stamp tone="ok" small>Clear</Stamp> : undefined,
    },
    {
      to: `${base}/dead-letters`,
      icon: 'mail',
      title: 'Dead letters',
      tone: dead ? 'danger' : undefined,
      detail: unavailable(queues) ?? (dead ? 'Jobs that used up every retry, waiting for a manual retry' : 'Every job finished or is still retrying'),
      status: queues.data ? dead ? <Stamp tone="danger" small>{num(dead)} waiting</Stamp> : <Stamp tone="ok" small>None</Stamp> : undefined,
    },
    {
      to: `${base}/faults`,
      icon: 'toggle',
      title: 'Fault switches',
      detail: unavailable(faults) ?? (faultsOn ? `${Object.keys(faultMap).filter((k) => Object.keys(faultMap[k] ?? {}).length).join(', ')}` : 'Every component runs normally'),
      status: faults.data ? faultsOn ? <Stamp tone="warn" small>{num(faultsOn)} on</Stamp> : <Stamp tone="neutral" small>All off</Stamp> : undefined,
    },
  ];

  return (
    <Page title="Operations" meta="The shared clock, queues, fault switches and the checks that must always hold.">
      <div className="grid-main wide-right">
        <SummaryCard icon="clock" title="System clock" status={stamp} to={`${base}/clock`} linkLabel="Open clock controls">
          <Panel state={clock} what="The system clock">
            {() => (
              <>
                <div className="bigclock" aria-live="off">
                  {nowMs != null ? clockTime(nowMs) : '—'}
                  <small>{nowMs != null ? `${dateOnly(nowMs)}, IST` : ''}</small>
                </div>
                <p className="small muted">{state} Every service reads this clock.</p>
              </>
            )}
          </Panel>
        </SummaryCard>
        <StatusBoard title="Health at a glance" rows={rows} />
      </div>
    </Page>
  );
}

/* ---------- one page per area ---------- */

export function OpsClock() {
  return (
    <Page title="System clock" meta="Every service reads this one clock. Move it forward, freeze it, or set it to run a day of the exam in minutes.">
      <ClockPanel />
    </Page>
  );
}

export function OpsQueues() {
  return (
    <Page title="Queues" meta="Depth, retries and workers for every background queue. Refreshes every 3 seconds.">
      <Queues />
    </Page>
  );
}

export function OpsDeadLetters() {
  return (
    <Page title="Dead letters" meta="Jobs that failed every retry. Fix the cause, then send them back to their queue.">
      <DeadLetters />
    </Page>
  );
}

export function OpsFaults() {
  return (
    <Page title="Fault switches" meta="Break a vendor or a worker on purpose to see the system recover.">
      <Faults />
    </Page>
  );
}

export function OpsInvariants() {
  return (
    <Page title="Invariants" meta="The checks that must hold at every moment: no seat given twice, no fee charged twice, no result seen early.">
      <Invariants />
    </Page>
  );
}

export function OpsTrace() {
  return (
    <Page title="Trace" meta="Follow one request through every service, queue and worker it touched.">
      <Traces />
    </Page>
  );
}

export function OpsAlerts() {
  return (
    <Page title="Alerts" meta="Disarmed revisions, stuck payments and failing invariants, newest first.">
      <Alerts />
    </Page>
  );
}

/* ---------- 1. clock ---------- */

function ClockPanel() {
  const clock = usePoll(() => api('ops', '/clock', { token: null }), 5000);
  useTick(1000);
  const [when, setWhen] = useState('');
  const act = useAction(async (body: Record<string, unknown>) => {
    const r = await api('ops', '/clock', { body });
    clock.reload();
    return r;
  });
  const { c, frozen, nowMs, state, stamp } = clockReading(clock);
  useEffect(() => {
    if (!when && c?.now) setWhen(toLocalInput(new Date(c.now)));
  }, [c?.now, when]);

  return (
    <Section id="clock" icon="clock" title="Shared clock" tools={stamp}>
      <Panel state={clock} what="The system clock">
        {() => (
          <>
            <div className="bigclock" aria-live="off">
              {nowMs != null ? clockTime(nowMs) : '—'}
              <small>{nowMs != null ? `${dateOnly(nowMs)}, IST` : ''}</small>
            </div>
            <p className="small muted">{state} Every service reads this clock.</p>
          </>
        )}
      </Panel>
      <div className="btn-group" role="group" aria-label="Move the clock forward">
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'advance', ms: 60_000 })}>+1 minute</button>
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'advance', ms: 3_600_000 })}>+1 hour</button>
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'advance', ms: 86_400_000 })}>+1 day</button>
      </div>
      <div className="actions tight">
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: frozen ? 'unfreeze' : 'freeze' })}>{frozen ? 'Unfreeze' : 'Freeze'}</button>
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'reset' })}>Back to real time</button>
        <Updated at={clock.at} />
      </div>
      <form
        className="inline-form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          act.run({ action: 'set', iso: new Date(when).toISOString() });
        }}
      >
        <Field label="Set the clock to" htmlFor="clock-set">
          <input id="clock-set" type="datetime-local" step={1} className="mono" value={when} onChange={(e) => setWhen(e.target.value)} />
        </Field>
        <button type="submit" className="btn primary" disabled={act.busy || !when}>Set</button>
      </form>
      <Problem error={act.error} what="The clock change" />
    </Section>
  );
}

/* ---------- 2. invariants ---------- */

function Invariants() {
  const inv = usePoll(() => api('ops', '/invariants'), 15000);
  const d: any = inv.data;
  const { all, failing } = invariantResults(d);
  return (
    <Section
      id="invariants"
      icon="shield"
      title="Checks across services"
      tools={
        <>
          {d?.checkedAt && <span className="small muted">Checked <span className="mono">{clockTime(d.checkedAt)}</span></span>}
          {d && (failing.length ? <Stamp tone="danger">{failing.length} failing</Stamp> : <Stamp tone="ok">All hold</Stamp>)}
          <button type="button" className="btn sm" onClick={() => inv.reload()} disabled={inv.loading}>
            <Icon name="refresh" size={16} />
            {inv.loading ? 'Checking…' : 'Check now'}
          </button>
        </>
      }
    >
      <Panel state={inv} what="The invariant report">
        {() =>
          all.length === 0 ? (
            <p className="small muted">No service reported any check.</p>
          ) : (
            <ul className="ruled checks inv-grid">
              {all.map((r, i) => (
                <li key={`${r.service}:${r.id ?? i}`}>
                  <span className="stack" style={{ gap: 2, flex: 1 }}>
                    <span>{r.name ?? humanize(r.id)}</span>
                    <span className="small muted">
                      <span className="mono">{r.service}</span>
                      {r.ok && r.detail && typeof r.detail === 'string' && r.detail.length < 60 ? ` · ${r.detail}` : ''}
                    </span>
                    {!r.ok && r.detail && <span className="small tone-danger">{String(r.detail)}</span>}
                  </span>
                  {r.ok ? <Stamp tone="ok" small>Holds</Stamp> : <Stamp tone="danger" small>Fails</Stamp>}
                </li>
              ))}
            </ul>
          )
        }
      </Panel>
    </Section>
  );
}

/* ---------- 3. queues and dead letters ---------- */

const queueNotes: Record<string, string> = {
  'allocation.run': 'Seat allocation runs, one at a time',
  'admit-card.urgent': 'Own slots, never behind bulk',
  'admit-card.bulk': 'Chunks of candidates per job',
  'scan.read': 'One job per stored sheet image',
  'scoring.chunk': 'Rescoring after a key changes',
  'notify.sms': 'Limited to 100 a second across all workers',
  'notify.whatsapp': 'Includes SMS fallbacks',
  'webhook.dept': 'One in flight per department, in order',
  'payments.reconcile': 'Checks unsettled orders every minute',
  'ev.public-query': 'Events for the lookup read model',
  'ev.notifications': 'Events that create messages',
};

/** Queues fed by a repeating job: its next tick always waits as one delayed job, which is not a retry. */
const scheduledQueues = new Set(['payments.reconcile']);

/** Delayed jobs that are retries: everything delayed except a scheduled queue's next tick. */
function retrying(r: any): number {
  return Math.max(0, Number(r.delayed ?? 0) - (scheduledQueues.has(r.name) ? 1 : 0));
}

/** One word for a queue's health, from its counts. */
function queueState(r: any): [Tone, string] {
  if (Number(r.paused) > 0) return ['warn', 'Paused'];
  if (Number(r.failed) > 0) return ['danger', 'Dead letters'];
  if (retrying(r) > 0) return ['warn', 'Retrying'];
  if (Number(r.active) > 0 || Number(r.waiting) > 0 || Number(r.prioritized) > 0) return ['info', 'Working'];
  if (Number(r.delayed) > 0) return ['ok', 'Scheduled'];
  return ['ok', 'Clear'];
}

function Queues() {
  const queues = usePoll(() => api('ops', '/queues'), 3000);
  return (
    <Section id="queues" icon="layers" title="Queue depths" tools={<Updated at={queues.at} />}>
      <Panel state={queues} what="Queue depths">
        {(d) => (
          <Table
            rows={arr(d, 'queues')}
            minWidth={820}
            rowKey={(r: any) => r.name}
            columns={[
              { key: 'name', label: 'Queue', mono: true },
              { key: 'state', label: 'State', render: (r: any) => { const [tone, text] = queueState(r); return <Stamp tone={tone} small>{text}</Stamp>; } },
              { key: 'waiting', label: 'Waiting', num: true, render: (r: any) => num(Number(r.waiting ?? 0) + Number(r.prioritized ?? 0)) },
              { key: 'active', label: 'Active', num: true, render: (r: any) => num(r.active ?? 0) },
              { key: 'delayed', label: 'Delayed', num: true, render: (r: any) => <span className={retrying(r) > 0 ? 'tone-warn strong' : 'muted'}>{num(r.delayed ?? 0)}</span> },
              { key: 'failed', label: 'Dead letters', num: true, render: (r: any) => <span className={Number(r.failed) > 0 ? 'tone-danger strong' : 'muted'}>{num(r.failed ?? 0)}</span> },
              { key: 'workers', label: 'Workers', num: true, render: (r: any) => num(r.workers ?? 0) },
              { key: 'note', label: 'Note', render: (r: any) => <span className="small muted">{Number(r.paused) > 0 ? 'Paused. ' : ''}{queueNotes[r.name] ?? (String(r.name).startsWith('ev.') ? 'Events for this service' : '')}</span> },
            ]}
          />
        )}
      </Panel>
    </Section>
  );
}

function DeadLetters() {
  const dead = usePoll(() => api('ops', '/dead-letters'), 10000);
  const retry = useAction(async (queue: string, id: string) => {
    const r = await api('ops', `/dead-letters/${encodeURIComponent(queue)}/${encodeURIComponent(id)}/retry`, { body: {} });
    dead.reload();
    return r;
  });
  const deadList: any[] = arr(dead.data, 'deadLetters');
  return (
    <Section id="dead-letters" icon="mail" title="Failed jobs" tools={<><Updated at={dead.at} />{dead.data ? (deadList.length ? <Stamp tone="danger">{deadList.length} waiting</Stamp> : <Stamp tone="ok">None</Stamp>) : null}</>}>
      <Problem error={retry.error} what="The retry" />
      <Panel state={dead} what="Dead letters">
        {() => (
          <Table
            rows={deadList}
            minWidth={820}
            empty="No dead letters. Every job either finished or is still retrying."
            rowKey={(r: any) => `${r.queue}:${r.id}`}
            columns={[
              { key: 'queue', label: 'Queue', mono: true },
              { key: 'id', label: 'Job', mono: true },
              { key: 'name', label: 'Kind', mono: true },
              { key: 'attemptsMade', label: 'Tries', num: true },
              { key: 'failedReason', label: 'Last error', render: (r: any) => <span className="break">{r.failedReason ?? '—'}</span> },
              { key: 'finishedOn', label: 'Failed', mono: true, render: (r: any) => dateTime(r.finishedOn) },
              {
                key: 'retry',
                label: <span className="visually-hidden">Action</span>,
                render: (r: any) => (
                  <button type="button" className="btn sm" disabled={retry.busy} onClick={() => retry.run(String(r.queue), String(r.id))} aria-label={`Retry job ${r.id} on ${r.queue}`}>
                    <Icon name="refresh" size={15} />
                    Retry
                  </button>
                ),
              },
            ]}
          />
        )}
      </Panel>
    </Section>
  );
}

/* ---------- 5. fault switches ---------- */

interface Preset {
  key: string;
  value: string | number | boolean;
  label: string;
}

const presets: Array<{ component: string; label: string; keys: Preset[] }> = [
  {
    component: 'payment-gateway',
    label: 'Payment gateway',
    keys: [
      { key: 'timeoutFirst', value: true, label: 'Time out the first request' },
      { key: 'duplicateCallback', value: true, label: 'Send the success callback twice' },
      { key: 'holdLateCallback', value: true, label: 'Hold the second callback back (late)' },
      { key: 'statusDisagrees', value: true, label: 'Status query disagrees with callback' },
      { key: 'doubleCapture', value: true, label: 'Capture the same payment twice' },
    ],
  },
  {
    component: 'sms',
    label: 'SMS vendor',
    keys: [
      { key: 'dropRate', value: 0.02, label: 'Share of messages silently dropped' },
      { key: 'ratePerSec', value: 100, label: 'Messages accepted a second' },
    ],
  },
  { component: 'whatsapp', label: 'WhatsApp vendor', keys: [{ key: 'receiptDelayMs', value: 300000, label: 'Delivery receipts late by (ms)' }] },
  {
    component: 'department',
    label: 'Departments',
    keys: [
      { key: 'down', value: true, label: 'Every department endpoint is down' },
      { key: 'down_DEP01', value: true, label: 'DEP01 is down' },
    ],
  },
  {
    component: 'hub',
    label: 'Scanning hub',
    keys: [
      { key: 'breakAtPct', value: 50, label: 'Break the upload at this percent' },
      { key: 'uploadTwice', value: true, label: 'Upload the same batch twice' },
    ],
  },
  { component: 'admit-card-worker', label: 'Admit-card worker', keys: [{ key: 'crashAfter', value: 500, label: 'Crash after this many jobs' }] },
  { component: 'scoring-worker', label: 'Scoring worker', keys: [{ key: 'crashAfter', value: 500, label: 'Crash after this many jobs' }] },
  { component: 'scoring', label: 'Scoring', keys: [{ key: 'sdOverride_S2', value: 19.1, label: 'Wrong SD for shift 2 (normalisation bug)' }] },
];

function parseValue(s: string): string | number | boolean | null {
  const t = s.trim();
  if (t === '') return null;
  if (t === 'true' || t === 'false') return t === 'true';
  if (!Number.isNaN(Number(t))) return Number(t);
  return t;
}

function Faults() {
  const faults = usePoll(() => api('ops', '/faults'), 10000);
  const current: Record<string, Record<string, unknown>> = (faults.data as any)?.faults ?? {};
  const known = new Set(presets.map((p) => p.component));
  const extra = Object.keys(current).filter((c) => !known.has(c));
  const groups = [...presets, ...extra.map((c) => ({ component: c, label: c, keys: [] as Preset[] }))];
  return (
    <Section id="faults" icon="toggle" title="Switches by component" tools={<span className="small muted">The scenario runner sets these too, from a seed</span>}>
      {faults.error && !faults.data && <Problem error={faults.error} what="Current fault switches" />}
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 16 }}>
        {groups.map((g) => (
          <FaultGroup key={g.component} component={g.component} label={g.label} keys={g.keys} values={current[g.component] ?? {}} onChanged={faults.reload} />
        ))}
      </div>
    </Section>
  );
}

function FaultGroup({ component, label, keys, values, onChanged }: { component: string; label: string; keys: Preset[]; values: Record<string, unknown>; onChanged: () => void }) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const set = useAction(async (body: Record<string, unknown>) => {
    const r = await api('ops', `/faults/${encodeURIComponent(component)}`, { body });
    onChanged();
    return r;
  });
  const clear = useAction(async () => {
    const r = await api('ops', `/faults/${encodeURIComponent(component)}`, { method: 'DELETE' });
    onChanged();
    return r;
  });
  const allKeys = [...keys.map((k) => k.key), ...Object.keys(values).filter((k) => !keys.some((p) => p.key === k))];
  const anyOn = Object.keys(values).length > 0;
  const onCount = Object.keys(values).length;
  return (
    <fieldset className="fault">
      <legend className="visually-hidden">{label}</legend>
      <div className="fault-head" aria-hidden="true">
        <div className="stack" style={{ gap: 0 }}>
          <strong>{label}</strong>
          {component !== label && <span className="mono small muted">{component}</span>}
        </div>
        {anyOn ? <Stamp tone="warn" small>{onCount} on</Stamp> : <Stamp tone="neutral" small>All off</Stamp>}
      </div>
      <div className="fault-rows">
        {allKeys.map((k) => {
          const p = keys.find((x) => x.key === k);
          const on = values[k] !== undefined;
          const id = `f-${component}-${k}`;
          const val = draft[k] ?? (on ? String(values[k]) : String(p?.value ?? ''));
          // Switches that only turn on carry `true`; the rest also need a value.
          const flag = p ? typeof p.value === 'boolean' : typeof values[k] === 'boolean';
          const numeric = p ? typeof p.value === 'number' : typeof values[k] === 'number';
          const changed = on && val.trim() !== '' && val !== String(values[k]);
          return (
            <div key={k} className="fault-row">
              <div className="fault-row-main">
                <label htmlFor={`${id}-sw`} className="fault-name">
                  <span>{p ? p.label : <span className="mono">{k}</span>}</span>
                  {p && <span className="mono small muted">{k}</span>}
                </label>
                <input
                  id={`${id}-sw`}
                  type="checkbox"
                  role="switch"
                  className="switch"
                  checked={on}
                  disabled={set.busy || (!on && !flag && val.trim() === '')}
                  onChange={() => set.run(on ? { [k]: null } : { [k]: flag && val.trim() === '' ? true : parseValue(val) })}
                />
              </div>
              {!flag && (
                <div className="actions tight">
                  <label className="visually-hidden" htmlFor={id}>
                    Value for {p ? p.label : k}
                  </label>
                  <input id={id} type={numeric ? 'number' : 'text'} step="any" className="mono" style={{ width: 130, height: 36, flex: '0 0 auto' }} value={val} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
                  {on && (
                    <button type="button" className="btn sm" disabled={set.busy || !changed} onClick={() => set.run({ [k]: parseValue(val) })}>
                      Update
                    </button>
                  )}
                  {on && <span className="small tone-warn">Now {String(values[k])}</span>}
                </div>
              )}
            </div>
          );
        })}
        <form
          className="actions tight fault-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!newKey.trim()) return;
            set.run({ [newKey.trim()]: parseValue(newVal) ?? true }).then(() => {
              setNewKey('');
              setNewVal('');
            });
          }}
        >
          <label className="visually-hidden" htmlFor={`fk-${component}`}>Other key for {component}</label>
          <input id={`fk-${component}`} type="text" className="mono" placeholder="other key" style={{ width: 130, height: 36, flex: '1 1 110px' }} value={newKey} onChange={(e) => setNewKey(e.target.value)} />
          <label className="visually-hidden" htmlFor={`fv-${component}`}>Value</label>
          <input id={`fv-${component}`} type="text" className="mono" placeholder="value" style={{ width: 90, height: 36, flex: '1 1 80px' }} value={newVal} onChange={(e) => setNewVal(e.target.value)} />
          <button type="submit" className="btn sm" disabled={!newKey.trim() || set.busy}>Set</button>
        </form>
        {anyOn && (
          <div>
            <button type="button" className="linkish" disabled={clear.busy} onClick={() => clear.run()}>
              Turn all off for {component}
            </button>
          </div>
        )}
        <Problem error={set.error ?? clear.error} what="The fault switch" />
      </div>
    </fieldset>
  );
}

/* ---------- 6. traces ---------- */

function Traces() {
  const [id, setId] = useState(() => lastFailedTraceId() ?? '');
  const trace = useAction((tid: string) => api('ops', `/traces/${encodeURIComponent(tid)}`));
  const spans: any[] = arr(trace.result, 'spans');
  const t0 = spans.length ? new Date(spans[0].at).getTime() : 0;
  return (
    <Section
      id="trace"
      icon="route"
      title="Follow a request"
      tools={
        <form
          className="actions tight"
          onSubmit={(e) => {
            e.preventDefault();
            if (id.trim()) trace.run(id.trim());
          }}
        >
          <label htmlFor="tid" className="caps">Trace ID</label>
          <input id="tid" type="text" className="mono" style={{ width: 240, height: 36 }} value={id} onChange={(e) => setId(e.target.value)} placeholder="tr_…" />
          <button type="submit" className="btn sm primary" disabled={!id.trim() || trace.busy}>{trace.busy ? 'Loading…' : 'Show'}</button>
          <button type="button" className="btn sm" onClick={() => setId(lastFailedTraceId() ?? '')} title="Trace id of the last request that failed in this browser">
            Last failure
          </button>
        </form>
      }
    >
      <Problem error={trace.error} what="The trace" />
      {trace.result === undefined ? (
        <p className="note" style={{ display: 'flex', gap: 10 }}>
          <Icon name="info" size={18} />
          <span>Every error message on these pages shows a trace id. Paste one here to follow the request through every service, queue and worker.</span>
        </p>
      ) : (
        <Table
          rows={spans}
          minWidth={680}
          empty="Nothing recorded for this trace (traces are kept 7 days)."
          rowKey={(_, i) => String(i)}
          columns={[
            { key: 'at', label: 'After', mono: true, render: (s: any) => duration(new Date(s.at).getTime() - t0).replace(/^0 ms$/, '0 ms') },
            { key: 'service', label: 'Service', render: (s: any) => <span className="chip">{s.service}</span> },
            {
              key: 'name',
              label: 'What happened',
              render: (s: any) => {
                const extra = Object.entries(s).filter(([k]) => !['at', 'service', 'name'].includes(k));
                return (
                  <>
                    <span className="mono">{s.name}</span>
                    {extra.length > 0 && <span className="small muted break"> {extra.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' ')}</span>}
                  </>
                );
              },
            },
          ]}
        />
      )}
    </Section>
  );
}

/* ---------- 7. alerts ---------- */

function Alerts() {
  const alerts = usePoll(() => api('ops', '/alerts'), 10000);
  return (
    <Section id="alerts" icon="alert" title="Recent alerts" tools={<Updated at={alerts.at} />}>
      <Panel state={alerts} what="Alerts">
        {(d) => {
          const list: any[] = arr(d, 'alerts');
          if (!list.length) return <p className="small muted">No alerts. Disarmed revisions, stuck payments and failing invariants show up here.</p>;
          return (
            <ul className="ruled log">
              {list.slice(0, 50).map((a, i) => {
                const extra = Object.entries(a).filter(([k]) => !['at', 'kind', 'message'].includes(k));
                return (
                  <li key={i}>
                    <span className="at">{clockTime(pick(a, 'at'))}</span>
                    <span className="stack" style={{ gap: 4 }}>
                      {a.kind && <span><Stamp small tone="warn">{humanize(a.kind)}</Stamp></span>}
                      <span>{pick(a, 'message') ?? ''}</span>
                      {extra.length > 0 && <span className="mono small muted break">{extra.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' ')}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          );
        }}
      </Panel>
    </Section>
  );
}
