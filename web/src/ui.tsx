import { Component, type ReactNode, useEffect, useId } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError, roleLabel, serviceLabel, signOut, useSession } from './api';
import { usePoll, useTick } from './hooks';
import { dateTime, humanize, isScalar, pick, scalarText, clockTime } from './fmt';
import type { Loaded } from './hooks';

/* ---------- icons: hand-drawn 24×24 strokes ---------- */

const paths = {
  home: 'M3.5 10.5 12 3.5l8.5 7M5.5 9v11h13V9M10 20v-5.5h4V20',
  file: 'M14 3.5H6.5a1.5 1.5 0 0 0-1.5 1.5v14a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V8.5zM14 3.5v5h5M8.5 13h7M8.5 16.5h4.5',
  rupee: 'M7 4.5h10M7 8.5h10M10 4.5c2.9 0 4.6 1.5 4.6 4s-1.7 4-4.6 4H7.5l7 7',
  card: 'M3.5 5.5h17a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-17a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1zM6 15.5c.5-1.4 1.6-2.2 3-2.2s2.5.8 3 2.2M14.5 10h4M14.5 13.5h3M9 11.3a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6z',
  flag: 'M5.5 21V4M5.5 4.5h11.5l-2.2 4 2.2 4H5.5',
  award: 'M12 14a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8.6 12.8 7 21l5-2.6 5 2.6-1.6-8.2',
  bell: 'M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7.5V12l3 2',
  users: 'M9 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.8-3.4 3.2-5.5 6.5-5.5s5.7 2.1 6.5 5.5M15.5 4.8a3.5 3.5 0 0 1 0 6.4M18 14.9c1.7.8 2.9 2.5 3.4 5.1',
  seat: 'M7 3.5h10V12H7zM5 12h14v3H5zM7 15v5.5M17 15v5.5',
  landmark: 'M3 9.5 12 4l9 5.5M4.5 20.5h15M4.5 17.5h15M6.5 10.5v7M10 10.5v7M14 10.5v7M17.5 10.5v7',
  alert: 'M12 3.8 2.8 19.5h18.4zM12 10v4.5M12 17.2v.1',
  access: 'M12 6.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM5 8.8l7 1.4 7-1.4M12 10.2v4.3L9 21M12 14.5l3 6.5',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  x: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5.5M12 7.8v.1',
  download: 'M12 4v11M7 10.5l5 5 5-5M5 20h14',
  key: 'M8 19a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM10.9 12.1 19.5 3.5M16 7l2.8 2.8M13.8 9.2l2 2',
  scan: 'M4 8.5V5.5a1.5 1.5 0 0 1 1.5-1.5h3M15.5 4h3A1.5 1.5 0 0 1 20 5.5v3M20 15.5v3a1.5 1.5 0 0 1-1.5 1.5h-3M8.5 20h-3A1.5 1.5 0 0 1 4 18.5v-3M7.5 12h9',
  upload: 'M12 15.5V4M7.5 8.5 12 4l4.5 4.5M4 14v4.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V14',
  headset: 'M4 15.5V12a8 8 0 0 1 16 0v3.5M4 15h3.2v5H5.5A1.5 1.5 0 0 1 4 18.5zM20 15h-3.2v5h1.7a1.5 1.5 0 0 0 1.5-1.5z',
  shield: 'M12 3 4.5 6v5.5c0 4.4 3.1 8.1 7.5 9.5 4.4-1.4 7.5-5.1 7.5-9.5V6zM8.6 12l2.4 2.4 4.4-4.6',
  activity: 'M3 12h4l3-7.5 4 15 3-7.5h4',
  layers: 'M12 3.5 3 8l9 4.5L21 8zM3 12.5l9 4.5 9-4.5M3 16.5 12 21l9-4.5',
  toggle: 'M7.5 6.5h9a5.5 5.5 0 0 1 0 11h-9a5.5 5.5 0 0 1 0-11zM16.5 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  search: 'M11 17.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM16 16l4.5 4.5',
  route: 'M6 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM8.5 6H15a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h6.5',
  calendar: 'M5.5 5h13a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-12A1.5 1.5 0 0 1 5.5 5zM4 10h16M8 3v4M16 3v4',
  chevron: 'M9.5 6l6 6-6 6',
  external: 'M14 4h6v6M20 4l-9 9M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5c1-3.8 3.9-6 7.5-6s6.5 2.2 7.5 6',
  logout: 'M9.5 20H5.5A1.5 1.5 0 0 1 4 18.5v-13A1.5 1.5 0 0 1 5.5 4h4M15 8l4 4-4 4M19 12H9.5',
  grid: 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z',
  sliders: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM9 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  list: 'M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.5M4.5 12h.5M4.5 17.5h.5',
  send: 'M20.5 3.5 10 14M20.5 3.5 14 20.5l-4-6.5-6.5-4z',
  mail: 'M4.5 5.5h15a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17V7a1.5 1.5 0 0 1 1.5-1.5zM3.5 7l8.5 6.5L20.5 7',
  book: 'M5 5a1.5 1.5 0 0 1 1.5-1.5H19V17H6.5A1.5 1.5 0 0 0 5 18.5zM5 18.5A1.5 1.5 0 0 0 6.5 20H19v-3',
  phone: 'M5.2 4h3.3l1.6 4-2.1 1.4a11 11 0 0 0 6.6 6.6l1.4-2.1 4 1.6v3.3a1.5 1.5 0 0 1-1.6 1.5C10.6 19.8 4.2 13.4 3.7 5.6A1.5 1.5 0 0 1 5.2 4z',
  hash: 'M9.5 4 7.5 20M16.5 4l-2 16M4.5 9h15.5M3.5 15h15.5',
  refresh: 'M19.5 11A7.5 7.5 0 0 0 6 6.6L4.5 8M4.5 3.5V8H9M4.5 13A7.5 7.5 0 0 0 18 17.4l1.5-1.4M19.5 20.5V16H15',
  chart: 'M4 20h16M7 16.5v-5M12 16.5V7M17 16.5v-8',
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 20, label, className, strokeWidth = 1.75 }: { name: IconName; size?: number; label?: string; className?: string; strokeWidth?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function IconTile({ name, tone }: { name: IconName; tone?: 'info' | 'ok' | 'warn' | 'danger' }) {
  return (
    <span className={`icon-tile${tone ? ` ${tone}` : ''}`} aria-hidden="true">
      <Icon name={name} size={20} />
    </span>
  );
}

/* ---------- marks ---------- */

/** Board emblem: a ring with an exam sheet inside. */
export function Emblem({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="20" cy="20" r="18.2" />
      <path d="M14.5 10.5h8l4 4v15a.9.9 0 0 1-.9.9H14.5a.9.9 0 0 1-.9-.9V11.4a.9.9 0 0 1 .9-.9z" />
      <path d="M22.5 10.5v4h4" />
      <path d="M16.6 19.2l1.4 1.4 2.6-2.8M22 19.5h2.4M16.6 25l1.4 1.4 2.6-2.8M22 25.3h2.4" />
    </svg>
  );
}

/** Kept for older imports. */
export const Crest = Emblem;

export function Tick({ size = 18, label }: { size?: number; label?: string }) {
  return (
    <span style={{ color: 'var(--ok-solid)', display: 'inline-flex' }}>
      <Icon name="check" size={size} strokeWidth={2.5} label={label} />
    </span>
  );
}

export function Cross({ size = 18, label }: { size?: number; label?: string }) {
  return (
    <span style={{ color: 'var(--danger-solid)', display: 'inline-flex' }}>
      <Icon name="x" size={size} strokeWidth={2.5} label={label} />
    </span>
  );
}

export function Pending({ size = 18, label }: { size?: number; label?: string }) {
  return (
    <span style={{ color: '#b45309', display: 'inline-flex' }}>
      <Icon name="clock" size={size} strokeWidth={2} label={label} />
    </span>
  );
}

/* ---------- app bar ---------- */

/** System time from the shared clock (ops service), ticking locally between polls. */
export function SystemTime() {
  const clock = usePoll(() => api('ops', '/clock', { token: null }), 15000);
  useTick(5000);
  if (!clock.data)
    return (
      <span className="systime">
        <Icon name="clock" size={15} />
        {clock.error ? 'System time unavailable' : 'System time …'}
      </span>
    );
  const c: any = clock.data;
  const frozen = c.frozenAt != null;
  const base = frozen ? Number(c.frozenAt) : new Date(c.now).getTime() + (Date.now() - (clock.at ?? Date.now()));
  return (
    <span className="systime" title="System time: every service reads this clock">
      <Icon name="clock" size={15} />
      <span>
        <span className="visually-hidden">System time </span>
        {dateTime(base)} IST{frozen ? ' (frozen)' : ''}
      </span>
    </span>
  );
}

function UserBox() {
  const session = useSession();
  const navigate = useNavigate();
  if (!session) return null;
  return (
    <>
      <span className="who">
        <strong>{session.username ?? session.candidateId ?? 'Signed in'}</strong>
        <span>{roleLabel[session.role] ?? session.role}</span>
      </span>
      <button
        type="button"
        className="btn on-dark"
        onClick={() => {
          signOut();
          navigate('/login');
        }}
      >
        <Icon name="logout" size={17} />
        Sign out
      </button>
    </>
  );
}

export function Brand() {
  return (
    <>
      <Emblem />
      <span className="brand-text">
        <span className="brand-name">ParikshaHub</span>
        <span className="brand-board">Saptagiri State Recruitment Board</span>
      </span>
    </>
  );
}

export function AppBar({ showUser = true }: { showUser?: boolean }) {
  return (
    <header>
      <div className="appbar">
        <div className="appbar-in">
          <Link className="brand" to="/" aria-label="ParikshaHub, Saptagiri State Recruitment Board: home">
            <Brand />
          </Link>
          <div className="appbar-right">
            <SystemTime />
            {showUser && <UserBox />}
          </div>
        </div>
      </div>
      <Tricolour />
    </header>
  );
}

export function Tricolour() {
  return (
    <div className="tricolour" aria-hidden="true">
      <span />
      <span />
      <span />
    </div>
  );
}

/** Older name for the app bar; the subtitle now lives in the sidebar. */
export function Masthead({ showUser = true }: { subtitle?: string; wide?: boolean; showUser?: boolean }) {
  return <AppBar showUser={showUser} />;
}

/* ---------- shell: app bar, sidebar, content ---------- */

export interface NavItem {
  to: string;
  label: string;
  icon?: IconName;
  end?: boolean;
}

export interface NavGroup {
  label?: string;
  items: NavItem[];
  sub?: boolean;
}

/**
 * Sidebar: every item is a route of its own. A sub group lists the pages of the open console;
 * while it shows, the console itself is marked "open" and the page inside it "active".
 */
export function SideNav({ groups, label, context }: { groups: NavGroup[]; label: string; context?: { title: string; sub?: string } }) {
  const hasSub = groups.some((g) => g.sub && g.items.length > 0);
  return (
    <aside className="side">
      <div className="side-in">
        {context && (
          <div className="side-ctx">
            <strong>{context.title}</strong>
            {context.sub && <span>{context.sub}</span>}
          </div>
        )}
        <nav aria-label={label} className="side-nav">
          {groups
            .filter((g) => g.items.length)
            .map((g, gi) => {
              const gid = `nav-g-${gi}`;
              return (
                <div key={gi} className={`nav-group${g.sub ? ' sub' : ''}${g.items.length === 1 && !g.sub ? ' single' : ''}`} role="group" aria-labelledby={g.label ? gid : undefined}>
                  {g.label && (
                    <span className="nav-label" id={gid}>
                      {g.label}
                    </span>
                  )}
                  {g.items.map((it) => {
                    const parent = !g.sub && hasSub;
                    return (
                      <NavLink
                        key={it.to + it.label}
                        to={it.to}
                        end={it.end}
                        className={({ isActive }) => `nav-item${g.sub ? ' sub' : ''}${isActive ? (parent ? ' open' : ' active') : ''}`}
                        aria-current={parent ? 'true' : 'page'}
                      >
                        {it.icon && <Icon name={it.icon} size={g.sub ? 18 : 20} />}
                        <span>{it.label}</span>
                      </NavLink>
                    );
                  })}
                </div>
              );
            })}
        </nav>
      </div>
    </aside>
  );
}

export function Shell({ nav, children }: { nav?: ReactNode; children: ReactNode }) {
  // Each sidebar item is its own page: start every page at the top.
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <AppBar />
      {nav ? (
        <div className="shell">
          {nav}
          <div className="content">{children}</div>
        </div>
      ) : (
        children
      )}
    </>
  );
}

/* ---------- structure ---------- */

export function Section({
  title,
  id,
  tools,
  children,
  className,
  icon,
}: {
  /** Old numbered headings; no longer shown. */
  n?: number | string;
  title: ReactNode;
  id?: string;
  tools?: ReactNode;
  children?: ReactNode;
  className?: string;
  icon?: IconName;
}) {
  const hid = useId();
  return (
    <section id={id} aria-labelledby={hid} className={`sec${className ? ` ${className}` : ''}`}>
      <div className="sec-head">
        <div className="sec-title">
          {icon && <IconTile name={icon} />}
          <h2 id={hid}>{title}</h2>
        </div>
        {tools && <div className="tools">{tools}</div>}
      </div>
      <Boundary>{children}</Boundary>
    </section>
  );
}

export type Tone = 'ok' | 'warn' | 'danger' | 'neutral' | 'info' | 'ink';

export function Stamp({ tone = 'info', small, children }: { tone?: Tone; small?: boolean; children: ReactNode }) {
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
      <Icon name={unavailable ? 'info' : 'alert'} size={18} />
      <div className="problem-body">
      {unavailable ? (
        <span>
          <strong>Service unavailable. </strong>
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
          <Icon name="alert" size={18} />
          <div className="problem-body">
            <span>This part of the page could not show the data it received.</span>
            <span className="trace">{this.state.error.message}</span>
            <span>
              <button type="button" className="linkish" onClick={() => this.setState({ error: null })}>
                Try again
              </button>
            </span>
          </div>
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
  /** Small line under the number. */
  sub?: ReactNode;
  icon?: IconName;
}

/** KPI row: one stat card per figure (compact tiles with `thin`). */
export function Kpis({ items, thin }: { items: Kpi[]; thin?: boolean }) {
  return (
    <div className={`kpis${thin ? ' thin' : ''}`}>
      {items.map((k, i) => (
        <div className="kpi" key={i}>
          <div className="kpi-top">
            <span className="kpi-label">{k.label}</span>
            {k.icon && !thin && <IconTile name={k.icon} tone={k.tone === 'danger' ? 'danger' : k.tone === 'warn' ? 'warn' : undefined} />}
          </div>
          <div className={`v${k.tone ? ` tone-${k.tone}` : ''}`}>
            {k.value}
            {k.of !== undefined && <small> of {k.of}</small>}
          </div>
          {k.sub && <span className="kpi-sub">{k.sub}</span>}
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
                const cls = [c.num ? 'num' : '', c.mono && !c.num ? 'mono' : ''].filter(Boolean).join(' ') || undefined;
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
            Array.isArray(v) ? <span className="mono">{v.map((x) => scalarText(x)).join(', ') || '—'}</span> : /status|state/i.test(k) ? <StatusStamp status={v} /> : <span className={/id$|Id$|hash/i.test(k) ? 'mono' : typeof v === 'number' ? 'tnum' : undefined}>{scalarText(v)}</span>,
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

/** Page heading: the page name, a line on what it is for, and optional controls on the right. */
export function PageHead({ title, meta, right }: { title: ReactNode; meta?: ReactNode; right?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {meta && <p className="meta">{meta}</p>}
      </div>
      {right}
    </div>
  );
}

/** Link to a page, with a chevron. */
export function OpenLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="linkish">
      {children}
      <Icon name="chevron" size={16} />
    </Link>
  );
}

/** Compact card for an overview: icon, title, status on the right, a few lines, and a link to the full page. */
export function SummaryCard({ icon, title, status, to, linkLabel, children }: { icon: IconName; title: ReactNode; status?: ReactNode; to: string; linkLabel: string; children: ReactNode }) {
  const hid = useId();
  return (
    <section className="card summary-card" aria-labelledby={hid}>
      <div className="sec-head">
        <div className="sec-title">
          <IconTile name={icon} />
          <h2 id={hid}>{title}</h2>
        </div>
        {status}
      </div>
      <div className="stack tight">
        <Boundary>{children}</Boundary>
      </div>
      <div className="card-foot">
        <OpenLink to={to}>{linkLabel}</OpenLink>
      </div>
    </section>
  );
}

export interface BoardRow {
  to: string;
  icon: IconName;
  title: ReactNode;
  detail?: ReactNode;
  status?: ReactNode;
  tone?: 'info' | 'ok' | 'warn' | 'danger';
}

/** One card listing each area of a console, its state in a line, and a link to its page. */
export function StatusBoard({ title, rows, tools }: { title: ReactNode; rows: BoardRow[]; tools?: ReactNode }) {
  const hid = useId();
  return (
    <section className="card" aria-labelledby={hid}>
      <div className="sec-head">
        <h2 id={hid}>{title}</h2>
        {tools && <div className="tools">{tools}</div>}
      </div>
      <ul className="board">
        {rows.map((r) => (
          <li key={r.to}>
            <Link to={r.to} className="board-row">
              <IconTile name={r.icon} tone={r.tone} />
              <span className="board-text">
                <strong>{r.title}</strong>
                {r.detail != null && <span className="small muted">{r.detail}</span>}
              </span>
              <span className="board-status">{r.status}</span>
              <Icon name="chevron" size={18} className="board-go" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Updated({ at }: { at: number | null }) {
  if (!at) return null;
  return <span className="small muted">Updated {clockTime(at)}</span>;
}
