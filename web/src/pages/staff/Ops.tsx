import { useEffect, useState, type FormEvent } from 'react';
import { api, lastFailedTraceId } from '../../api';
import { useAction, usePoll, useTick } from '../../hooks';
import { arr, clockTime, dateOnly, dateTime, duration, humanize, num, pick, toLocalInput } from '../../fmt';
import { Cross, Field, Panel, Problem, Section, Stamp, Table, Tick, Updated } from '../../ui';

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
  const c: any = clock.data;
  useEffect(() => {
    if (!when && c?.now) setWhen(toLocalInput(new Date(c.now)));
  }, [c?.now, when]);
  const frozen = c?.frozenAt != null;
  const nowMs = c ? (frozen ? Number(c.frozenAt) : new Date(c.now).getTime() + (Date.now() - (clock.at ?? Date.now()))) : null;
  const offset = Number(c?.offsetMs ?? 0);
  const state = !c ? '' : frozen ? `Frozen. Every service sees this exact instant.` : Math.abs(offset) < 2000 ? 'Running on real time.' : `Running, ${duration(offset)} ${offset > 0 ? 'ahead of' : 'behind'} real time.`;

  return (
    <Section n={1} title="System clock" className="col" tools={<Updated at={clock.at} />}>
      <Panel state={clock} what="The system clock">
        {() => (
          <>
            <div className="bigclock" aria-live="off">
              {nowMs != null ? `${dateOnly(nowMs)} · ${clockTime(nowMs)} IST` : '—'}
            </div>
            <p className="small muted">{state} Every service reads this clock.</p>
          </>
        )}
      </Panel>
      <div className="actions tight">
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'advance', ms: 60_000 })}>+1 minute</button>
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'advance', ms: 3_600_000 })}>+1 hour</button>
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'advance', ms: 86_400_000 })}>+1 day</button>
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: frozen ? 'unfreeze' : 'freeze' })}>{frozen ? 'Unfreeze' : 'Freeze'}</button>
        <button type="button" className="btn" disabled={act.busy} onClick={() => act.run({ action: 'reset' })}>Back to real time</button>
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
        <button type="submit" className="btn" disabled={act.busy || !when}>Set</button>
      </form>
      <Problem error={act.error} what="The clock change" />
    </Section>
  );
}

/* ---------- 2. invariants ---------- */

function Invariants() {
  const inv = usePoll(() => api('ops', '/invariants'), 15000);
  const d: any = inv.data;
  const services: any[] = arr(d, 'services');
  const all = services.flatMap((s) => arr(s, 'results').map((r: any) => ({ ...r, service: s.service, unreachable: s.unreachable })));
  const failing = all.filter((r) => r.ok === false);
  return (
    <Section
      n={2}
      title="Invariants"
      className="col-2"
      tools={
        <>
          {d?.checkedAt && <span className="small muted">Checked <span className="mono">{clockTime(d.checkedAt)}</span></span>}
          {d && (failing.length ? <Stamp tone="danger">{failing.length} failing</Stamp> : <Stamp tone="ok">All hold</Stamp>)}
          <button type="button" className="btn" onClick={() => inv.reload()} disabled={inv.loading}>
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
            <ol className="ruled checks inv-grid">
              {all.map((r, i) => (
                <li key={`${r.service}:${r.id ?? i}`}>
                  {r.ok ? <Tick label="Holds" /> : <Cross label="Fails" />}
                  <span className="mono small muted" style={{ minWidth: 22 }}>{i + 1}</span>
                  <span>
                    {r.name ?? humanize(r.id)} <span className="mono small muted">{r.service}</span>
                    {!r.ok && r.detail && (
                      <>
                        <br />
                        <span className="small tone-danger">{String(r.detail)}</span>
                      </>
                    )}
                    {r.ok && r.detail && typeof r.detail === 'string' && r.detail.length < 60 && <span className="small muted"> ({r.detail})</span>}
                  </span>
                </li>
              ))}
            </ol>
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

function Queues() {
  const queues = usePoll(() => api('ops', '/queues'), 3000);
  const dead = usePoll(() => api('ops', '/dead-letters'), 10000);
  const retry = useAction(async (queue: string, id: string) => {
    const r = await api('ops', `/dead-letters/${encodeURIComponent(queue)}/${encodeURIComponent(id)}/retry`, { body: {} });
    dead.reload();
    queues.reload();
    return r;
  });
  const deadList: any[] = arr(dead.data, 'deadLetters');
  return (
    <>
      <Section n={3} title="Queues" tools={<Updated at={queues.at} />}>
        <Panel state={queues} what="Queue depths">
          {(d) => (
            <Table
              rows={arr(d, 'queues')}
              minWidth={820}
              rowKey={(r: any) => r.name}
              columns={[
                { key: 'name', label: 'Queue', mono: true },
                { key: 'waiting', label: 'Waiting', num: true, render: (r: any) => num(Number(r.waiting ?? 0) + Number(r.prioritized ?? 0)) },
                { key: 'active', label: 'Active', num: true, render: (r: any) => num(r.active ?? 0) },
                { key: 'delayed', label: 'Delayed', num: true, render: (r: any) => <span className={Number(r.delayed) > 0 ? 'tone-warn strong' : undefined}>{num(r.delayed ?? 0)}</span> },
                { key: 'failed', label: 'Dead letters', num: true, render: (r: any) => <span className={Number(r.failed) > 0 ? 'tone-danger strong' : undefined}>{num(r.failed ?? 0)}</span> },
                { key: 'workers', label: 'Workers', num: true, render: (r: any) => num(r.workers ?? 0) },
                { key: 'note', label: 'Note', render: (r: any) => <span className="muted">{Number(r.paused) > 0 ? 'Paused. ' : ''}{queueNotes[r.name] ?? (String(r.name).startsWith('ev.') ? 'Events for this service' : '')}</span> },
              ]}
            />
          )}
        </Panel>
      </Section>

      <Section n={4} title="Dead letters" tools={<Updated at={dead.at} />}>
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
                      Retry
                    </button>
                  ),
                },
              ]}
            />
          )}
        </Panel>
      </Section>
    </>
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
    <Section n={5} title="Fault switches" tools={<span className="small muted">The scenario runner sets these too, from a seed</span>}>
      {faults.error && !faults.data && <Problem error={faults.error} what="Current fault switches" />}
      <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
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
  return (
    <fieldset>
      <legend>
        {label} <span className="mono" style={{ textTransform: 'none', letterSpacing: 0 }}>{component !== label ? `· ${component}` : ''}</span>
      </legend>
      <div className="stack tight" style={{ paddingTop: 6 }}>
        {allKeys.map((k) => {
          const p = keys.find((x) => x.key === k);
          const on = values[k] !== undefined;
          const id = `f-${component}-${k}`;
          const val = draft[k] ?? (on ? String(values[k]) : String(p?.value ?? ''));
          return (
            <div key={k} className="stack tight" style={{ borderBottom: '1px solid var(--rule)', paddingBottom: 8 }}>
              <label htmlFor={id} className="small">
                <span className="mono strong">{k}</span>
                {p && <span className="muted"> · {p.label}</span>}{' '}
                {on ? <Stamp tone="warn" small>on: {String(values[k])}</Stamp> : <Stamp tone="neutral" small>off</Stamp>}
              </label>
              <div className="actions tight">
                <input id={id} type="text" className="mono" style={{ width: 110, minHeight: 36, flex: '0 0 auto' }} value={val} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
                <button type="button" className="btn sm" disabled={set.busy || val.trim() === ''} onClick={() => set.run({ [k]: parseValue(val) })}>
                  {on ? 'Update' : 'Turn on'}
                </button>
                {on && (
                  <button type="button" className="btn sm" disabled={set.busy} onClick={() => set.run({ [k]: null })}>
                    Turn off
                  </button>
                )}
              </div>
            </div>
          );
        })}
        <form
          className="actions tight"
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
          <input id={`fk-${component}`} type="text" className="mono" placeholder="other key" style={{ width: 120, minHeight: 36, flex: '0 0 auto' }} value={newKey} onChange={(e) => setNewKey(e.target.value)} />
          <label className="visually-hidden" htmlFor={`fv-${component}`}>Value</label>
          <input id={`fv-${component}`} type="text" className="mono" placeholder="value" style={{ width: 90, minHeight: 36, flex: '0 0 auto' }} value={newVal} onChange={(e) => setNewVal(e.target.value)} />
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
      n={6}
      title="Trace"
      tools={
        <form
          className="actions tight"
          onSubmit={(e) => {
            e.preventDefault();
            if (id.trim()) trace.run(id.trim());
          }}
        >
          <label htmlFor="tid" className="caps">Trace ID</label>
          <input id="tid" type="text" className="mono" style={{ width: 220 }} value={id} onChange={(e) => setId(e.target.value)} placeholder="tr_…" />
          <button type="submit" className="btn" disabled={!id.trim() || trace.busy}>{trace.busy ? 'Loading…' : 'Show'}</button>
          <button type="button" className="btn sm" onClick={() => setId(lastFailedTraceId() ?? '')} title="Trace id of the last request that failed in this browser">
            Last failure
          </button>
        </form>
      }
    >
      <Problem error={trace.error} what="The trace" />
      {trace.result === undefined ? (
        <p className="small muted">Every error message on these pages shows a trace id. Paste one here to follow the request through every service, queue and worker.</p>
      ) : (
        <Table
          rows={spans}
          minWidth={680}
          empty="Nothing recorded for this trace (traces are kept 7 days)."
          rowKey={(_, i) => String(i)}
          columns={[
            { key: 'at', label: 'After', mono: true, render: (s: any) => duration(new Date(s.at).getTime() - t0).replace(/^0 ms$/, '0 ms') },
            { key: 'service', label: 'Service', mono: true },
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
    <Section n={7} title="Alerts" tools={<Updated at={alerts.at} />}>
      <Panel state={alerts} what="Alerts">
        {(d) => {
          const list: any[] = arr(d, 'alerts');
          if (!list.length) return <p className="small muted">No alerts.</p>;
          return (
            <ul className="ruled log">
              {list.slice(0, 50).map((a, i) => {
                const extra = Object.entries(a).filter(([k]) => !['at', 'kind', 'message'].includes(k));
                return (
                  <li key={i}>
                    <span className="at">{clockTime(pick(a, 'at'))}</span>
                    <span>
                      {a.kind && <><Stamp small tone="warn">{humanize(a.kind)}</Stamp> </>}
                      {pick(a, 'message') ?? ''}
                      {extra.length > 0 && <span className="mono small muted break"> {extra.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' ')}</span>}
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

export function OpsPage() {
  return (
    <main id="main" className="wrap wide page" style={{ gap: 32 }}>
      <h1>Operations</h1>
      <div className="row stretch">
        <ClockPanel />
        <Invariants />
      </div>
      <Queues />
      <Faults />
      <Traces />
      <Alerts />
    </main>
  );
}
