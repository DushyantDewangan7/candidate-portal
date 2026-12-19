import { Component, type ReactNode, useId } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError, roleLabel, serviceLabel, signOut, useSession } from './api';
import { usePoll, useTick } from './hooks';
import { dateTime, humanize, isScalar, pick, scalarText, clockTime } from './fmt';
import type { Loaded } from './hooks';

/* ---------- marks ---------- */

export function Crest({ size = 44 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 44 44" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="22" cy="22" r="20.5" />
      <circle cx="22" cy="22" r="16.5" />
      <path d="M13 19l9-5 9 5M14 19h16M15.5 21v7M19.5 21v7M24.5 21v7M28.5 21v7M13 29.5h18" />
    </svg>
  );
}

export function Tick({ size = 16, label }: { size?: number; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="var(--green)" strokeWidth="2.75" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <path d="M5 12l5 5L20 7" />
    </svg>
  );
}

export function Cross({ size = 16, label }: { size?: number; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="var(--danger)" strokeWidth="2.75" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export function Pending({ size = 16, label }: { size?: number; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="var(--warn)" strokeWidth="2.25" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

/* ---------- masthead ---------- */

/** System time from the shared clock (ops service), ticking locally between polls. */
export function SystemTime() {
  const clock = usePoll(() => api('ops', '/clock', { token: null }), 15000);
  useTick(5000);
  if (!clock.data) return <span className="systime">{clock.error ? 'System time unavailable' : 'System time …'}</span>;
  const c: any = clock.data;
  const frozen = c.frozenAt != null;
  const base = frozen ? Number(c.frozenAt) : new Date(c.now).getTime() + (Date.now() - (clock.at ?? Date.now()));
  return (
    <span className="systime">
      System time {dateTime(base)} IST{frozen ? ' (frozen)' : ''}
    </span>
  );
}

function UserBox() {
  const session = useSession();
  const navigate = useNavigate();
  if (!session) return null;
  return (
    <>
      <span>
        {session.username ?? session.candidateId ?? 'Signed in'} · {roleLabel[session.role] ?? session.role}
      </span>
      <button
        type="button"
        className="btn"
        onClick={() => {
          signOut();
          navigate('/login');
        }}
      >
        Sign out
      </button>
    </>
  );
}

export function Masthead({ subtitle, wide, showUser = true }: { subtitle: string; wide?: boolean; showUser?: boolean }) {
  return (
    <header className="mast">
      <div className={`wrap mast-in${wide ? ' wide' : ''}`}>
        <Link className="brand" to="/" aria-label="ParikshaHub home">
          <Crest />
          <span className="brand-text">
            <span className="kicker">ParikshaHub</span>
            <span className="board">Saptagiri State Recruitment Board</span>
            <span className="sub">{subtitle}</span>
          </span>
        </Link>
        <div className="mast-right">
          <SystemTime />
          {showUser && <UserBox />}
        </div>
      </div>
    </header>
  );
}

export interface TabItem {
  to: string;
  label: string;
  end?: boolean;
}

/** Tabs under the masthead. Hash links ("/candidate#fee") count as current only when the hash matches. */
export function Tabs({ items, label, wide }: { items: TabItem[]; label: string; wide?: boolean }) {
  const loc = useLocation();
  const isCurrent = (it: TabItem) => {
    const [path, hash] = it.to.split('#');
    const onPath = it.end ? loc.pathname === path : loc.pathname === path || loc.pathname.startsWith(`${path}/`);
    if (!onPath) return false;
    if (hash) return loc.hash === `#${hash}`;
    return !loc.hash || !items.some((o) => o.to === `${path}${loc.hash}`);
  };
  return (
    <nav className="tabs" aria-label={label}>
      <div className={`wrap${wide ? ' wide' : ''}`}>
        {items.map((it) => (
          <Link key={it.to + it.label} to={it.to} aria-current={isCurrent(it) ? 'page' : undefined}>
            {it.label}
          </Link>
        ))}
      </div>
    </nav>
  );
}

/* ---------- structure ---------- */

export function Section({
  n,
  title,
  id,
  tools,
  children,
  className,
}: {
  n?: number | string;
  title: ReactNode;
  id?: string;
  tools?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const hid = useId();
  return (
    <section id={id} aria-labelledby={hid} className={`sec${className ? ` ${className}` : ''}`}>
      <div className="sec-head">
        <h2 id={hid}>
          {n !== undefined ? `${n} · ` : ''}
          {title}
        </h2>
        {tools && <div className="tools">{tools}</div>}
      </div>
      <Boundary>{children}</Boundary>
    </section>
  );
}

export type Tone = 'ok' | 'warn' | 'danger' | 'neutral' | 'ink';

export function Stamp({ tone = 'ink', small, children }: { tone?: Tone; small?: boolean; children: ReactNode }) {
  return <span className={`stamp tone-${tone}${small ? ' sm' : ''}`}>{children}</span>;
}

/** Tone for a status word. */
export function toneOf(status: unknown): Tone {
  const s = String(status ?? '').toUpperCase();
  if (!s) return 'neutral';
  if (/(FAIL|ERROR|REJECT|INVALID|WITHDRAWN|REVOKED|CANCEL|DEAD|EXHAUST|DOWN|MISMATCH|DUPLICATE|NOT_UPHELD|NOT UPHELD|DISARM)/.test(s)) {
    return /NOT_UPHELD|NOT UPHELD|REJECT/.test(s) ? 'neutral' : 'danger';
  }
  if (/(PROCESS|PENDING|RETRY|DELAY|WAIT|QUEUE|RUNNING|STAGED|SCHEDULED|AWAIT|PARTIAL|REPLACED|SUPERSEDED|HELD|OPEN|PROVISIONAL|ARMED)/.test(s)) return 'warn';
  if (/(PAID|OK|VALID|READY|ISSUED|DONE|COMPLETE|SUCCE|DELIVER|CONFIRM|UPHELD|PUBLISH|FINAL|CAPTURED|SCORED|ACTIVE|CURRENT|SENT|WAIVED|RESOLVED|REFUNDED)/.test(s)) return 'ok';
  return 'neutral';
}

export function StatusStamp({ status, small = true, label }: { status: unknown; small?: boolean; label?: ReactNode }) {
  if (status === undefined || status === null || status === '') return <span className="muted">—</span>;
  return (
    <Stamp tone={toneOf(status)} small={small}>
      {label ?? humanize(status)}
    </Stamp>
  );
}

/* ---------- problems and loading ---------- */

export function Problem({ error, what }: { error: ApiError | Error | null | undefined; what?: string }) {
  if (!error) return null;
  const e = error as ApiError;
  const unavailable = e instanceof ApiError && e.unavailable;
  const service = e instanceof ApiError && e.service ? serviceLabel[e.service] : null;
  return (
    <div className={`problem${unavailable ? ' unavailable' : ''}`} role="alert">
      {unavailable ? (
        <span>
          <Stamp tone="neutral" small>
            Service unavailable
          </Stamp>{' '}
          {what ? `${what} cannot be shown right now` : `${service ?? 'This'} service did not answer`}. The rest of the page still works.
        </span>
      ) : (
        <span>
          <strong>{e.status === 401 ? 'Sign in again: ' : e.status === 403 ? 'Not allowed: ' : ''}</strong>
          {e.message}
        </span>
      )}
      {e instanceof ApiError && e.traceId && (
        <span className="trace">
          Trace {e.traceId}
          {e.status > 0 ? ` · HTTP ${e.status}` : ''}
        </span>
      )}
      {e instanceof ApiError && Array.isArray(e.details) && e.details.length > 0 && !unavailable && (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
          {e.details.slice(0, 8).map((d: any, i: number) => (
            <li key={i}>{typeof d === 'string' ? d : d?.message ? `${(d.path ?? []).join('.')} ${d.message}`.trim() : d?.name ? `${d.name}${d.detail ? `: ${d.detail}` : ''}` : JSON.stringify(d)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Renders a loaded value: "Loading…", then the content; on failure only this panel shows the
 * problem (with "service unavailable" when the service is down). `notFound` handles a 404 as
 * an ordinary empty state.
 */
export function Panel<T>({
  state,
  children,
  what,
  notFound,
}: {
  state: Loaded<T>;
  children: (data: T) => ReactNode;
  what?: string;
  notFound?: ReactNode | ((e: ApiError) => ReactNode);
}) {
  if (state.data === undefined) {
    if (state.error) {
      if (notFound !== undefined && state.error.status === 404) return <>{typeof notFound === 'function' ? notFound(state.error) : notFound}</>;
      return <Problem error={state.error} what={what} />;
    }
    return <p className="loading">Loading…</p>;
  }
  return (
    <>
      <Boundary>{children(state.data)}</Boundary>
      {state.error && <Problem error={state.error} what={what ? `Fresh ${what.toLowerCase()}` : undefined} />}
    </>
  );
}

/** Keeps a rendering error inside one panel instead of blanking the page. */
export class Boundary extends Component<{ children?: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="problem" role="alert">
          <span>This part of the page could not show the data it received.</span>
          <span className="trace">{this.state.error.message}</span>
          <span>
            <button type="button" className="linkish" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
          </span>
        </div>
      );
    }
    return this.props.children ?? null;
  }
}

/* ---------- data display ---------- */

export function DL({ rows, stacked }: { rows: Array<[ReactNode, ReactNode] | null | false | undefined>; stacked?: boolean }) {
  const list = rows.filter(Boolean) as Array<[ReactNode, ReactNode]>;
  if (stacked) {
    return (
      <dl className="dl stacked">
        {list.map(([k, v], i) => (
          <div key={i}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return (
    <dl className="dl">
      {list.map(([k, v], i) => (
        <Pair key={i} k={k} v={v} />
      ))}
    </dl>
  );
}

function Pair({ k, v }: { k: ReactNode; v: ReactNode }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  );
}

export interface Kpi {
  label: ReactNode;
  value: ReactNode;
  of?: ReactNode;
  tone?: Tone;
}

export function Kpis({ items, thin }: { items: Kpi[]; thin?: boolean }) {
  return (
    <div className={`kpis${thin ? ' thin' : ''}`}>
      {items.map((k, i) => (
        <div className="kpi" key={i}>
          <div className="caps">{k.label}</div>
          <div className={`v${k.tone ? ` tone-${k.tone}` : ''}`}>
            {k.value}
            {k.of !== undefined && <small> of {k.of}</small>}
          </div>
        </div>
      ))}
    </div>
  );
}

export function Progress({ value, label }: { value: number; label: string }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <div className="bar" role="progressbar" aria-label={label} aria-valuenow={Math.round(v)} aria-valuemin={0} aria-valuemax={100}>
      <div style={{ width: `${v}%` }} />
    </div>
  );
}

export interface Column<R> {
  key: string;
  label: ReactNode;
  num?: boolean;
  mono?: boolean;
  render?: (row: R) => ReactNode;
}

/** A register table. Without columns it derives them from the rows' scalar fields. */
export function Table<R = any>({
  rows,
  columns,
  empty = 'Nothing yet.',
  minWidth,
  rowKey,
  caption,
}: {
  rows: R[];
  columns?: Column<R>[];
  empty?: ReactNode;
  minWidth?: number;
  rowKey?: (r: R, i: number) => string;
  caption?: string;
}) {
  if (!rows.length) return <p className="muted small">{empty}</p>;
  const cols: Column<R>[] = columns ?? deriveColumns(rows);
  return (
    <div className="tbl-wrap">
      <table className="t" style={minWidth ? { minWidth } : undefined}>
        {caption && <caption className="visually-hidden">{caption}</caption>}
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c.key} scope="col" className={c.num ? 'num' : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={rowKey ? rowKey(r, i) : String(pick(r, 'id', 'seq') ?? i)}>
              {cols.map((c, ci) => {
                const content = c.render ? c.render(r) : scalarText((r as any)?.[c.key]);
                const cls = [c.num ? 'num' : '', c.mono || c.num ? 'mono' : ''].filter(Boolean).join(' ') || undefined;
                return ci === 0 ? (
                  <th key={c.key} scope="row" className={cls}>
                    {content}
                  </th>
                ) : (
                  <td key={c.key} className={cls}>
                    {content}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function deriveColumns<R>(rows: R[]): Column<R>[] {
  const keys: string[] = [];
  for (const r of rows.slice(0, 20)) {
    if (r && typeof r === 'object') for (const [k, v] of Object.entries(r)) if (isScalar(v) && !keys.includes(k)) keys.push(k);
  }
  return keys.slice(0, 9).map((k) => ({
    key: k,
    label: humanize(k),
    mono: /id$|Id$|hash|seq|no$|No$|At$|at$|code/i.test(k),
    num: rows.every((r: any) => r?.[k] == null || typeof r[k] === 'number') && !/id$|Id$|seq/i.test(k),
    render: /status|state|verdict|outcome/i.test(k) ? (r: any) => <StatusStamp status={r?.[k]} /> : undefined,
  }));
}

/**
 * Generic view of an unknown JSON value: scalars as a definition list, arrays of objects as a
 * table, nested objects recursively. Used where the service's response shape may vary.
 */
export function Data({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value === null || value === undefined) return <p className="muted small">Nothing to show.</p>;
  if (isScalar(value)) return <span>{scalarText(value)}</span>;
  if (Array.isArray(value)) {
    if (!value.length) return <p className="muted small">None.</p>;
    if (value.every(isScalar)) return <span className="mono">{value.map((v) => scalarText(v)).join(', ')}</span>;
    return <Table rows={value as any[]} />;
  }
  if (depth > 3) return <pre className="pre">{JSON.stringify(value, null, 2)}</pre>;
  const entries = Object.entries(value as Record<string, unknown>);
  const scalars = entries.filter(([, v]) => isScalar(v) || (Array.isArray(v) && v.every(isScalar)));
  const nested = entries.filter(([, v]) => !(isScalar(v) || (Array.isArray(v) && v.every(isScalar))) && v !== undefined);
  return (
    <div className="stack">
      {scalars.length > 0 && (
        <DL
          rows={scalars.map(([k, v]) => [
            humanize(k),
            Array.isArray(v) ? <span className="mono">{v.map((x) => scalarText(x)).join(', ') || '—'}</span> : /status|state/i.test(k) ? <StatusStamp status={v} /> : <span className={typeof v === 'number' || /id$|Id$|hash/i.test(k) ? 'mono' : undefined}>{scalarText(v)}</span>,
          ])}
        />
      )}
      {nested.map(([k, v]) => (
        <div key={k} className="stack tight">
          <span className="caps">{humanize(k)}</span>
          <Data value={v} depth={depth + 1} />
        </div>
      ))}
    </div>
  );
}

/* ---------- forms ---------- */

export function Field({ label, children, hint, htmlFor }: { label: ReactNode; children: ReactNode; hint?: ReactNode; htmlFor?: string }) {
  return (
    <div className="field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}

export function Busy({ busy, children, idle }: { busy: boolean; children: ReactNode; idle?: ReactNode }) {
  return <>{busy ? children : idle}</>;
}

export function PageTitle({ children, meta, right }: { children: ReactNode; meta?: ReactNode; right?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{children}</h1>
        {meta && <p className="meta mono">{meta}</p>}
      </div>
      {right}
    </div>
  );
}

export function Updated({ at }: { at: number | null }) {
  if (!at) return null;
  return <span className="small muted">Updated {clockTime(at)}</span>;
}
