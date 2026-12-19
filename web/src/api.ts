/**
 * Tiny fetch client for the ParikshaHub services. Every call goes to `/api/<service><path>`
 * (Vite proxies it in dev, nginx in production). It sends the JWT, a fresh `x-trace-id`, and
 * turns non-2xx answers into an ApiError carrying the server's message and the trace id.
 */
import { useSyncExternalStore } from 'react';

export type Service =
  | 'registration'
  | 'payments'
  | 'exam-ops'
  | 'admit-cards'
  | 'scanning'
  | 'scoring'
  | 'notifications'
  | 'public-query'
  | 'ops';

export type Role = 'candidate' | 'controller' | 'finance' | 'expert' | 'hub' | 'department' | 'helpdesk' | 'ops' | 'invigilator';

export const serviceLabel: Record<Service, string> = {
  registration: 'Registration',
  payments: 'Payments',
  'exam-ops': 'Exam operations',
  'admit-cards': 'Admit cards',
  scanning: 'Scanning',
  scoring: 'Scoring',
  notifications: 'Notifications',
  'public-query': 'Public lookup',
  ops: 'Operations',
};

/* ---------- session (JWT + role in localStorage) ---------- */

export interface Session {
  token: string;
  role: Role;
  username?: string;
  candidateId?: string | null;
  departmentId?: string | null;
  hubId?: string | null;
}

const SESSION_KEY = 'ph.session';
const listeners = new Set<() => void>();
let cached: Session | null | undefined;

function readStored(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    const s = raw ? (JSON.parse(raw) as Session) : null;
    return s && typeof s.token === 'string' && typeof s.role === 'string' ? s : null;
  } catch {
    return null;
  }
}

export function getSession(): Session | null {
  if (cached === undefined) cached = readStored();
  return cached;
}

export function setSession(s: Session | null): void {
  cached = s;
  try {
    if (s) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(s));
      localStorage.setItem('ph.token', s.token);
      localStorage.setItem('ph.role', s.role);
    } else {
      localStorage.removeItem(SESSION_KEY);
      localStorage.removeItem('ph.token');
      localStorage.removeItem('ph.role');
    }
  } catch {
    /* storage unavailable (private mode): keep the session in memory only */
  }
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  const onStorage = (e: StorageEvent) => {
    if (e.key === SESSION_KEY) {
      cached = readStored();
      l();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(l);
    window.removeEventListener('storage', onStorage);
  };
}

export function useSession(): Session | null {
  return useSyncExternalStore(subscribe, getSession, () => null);
}

/* ---------- errors and trace ids ---------- */

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public traceId: string | null,
    public service: Service | null,
    public code?: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
  /** The service did not answer at all (down, proxy error, gateway error). */
  get unavailable(): boolean {
    return this.code === 'unavailable' || this.status === 0 || this.status === 502 || this.status === 503 || this.status === 504;
  }
}

let lastFailed: string | null = null;
const traceListeners = new Set<() => void>();
/** Trace id of the most recent failed request (shown in error messages, prefilled in the ops trace viewer). */
export function lastFailedTraceId(): string | null {
  return lastFailed;
}
function noteFailure(traceId: string | null) {
  lastFailed = traceId;
  traceListeners.forEach((l) => l());
}

export function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new ApiError(msg, -1, null, null, 'client_error');
}

function newTraceId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return 'tr_' + Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}

/* ---------- the client ---------- */

export interface ApiOptions {
  method?: string;
  body?: unknown;
  /** Override the stored token; pass null to send none. */
  token?: string | null;
  query?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
}

export interface ApiResult<T> {
  status: number;
  data: T;
  traceId: string | null;
}

export async function apiResponse<T = any>(service: Service, path: string, opts: ApiOptions = {}): Promise<ApiResult<T>> {
  const sentTrace = newTraceId();
  const headers: Record<string, string> = { accept: 'application/json', 'x-trace-id': sentTrace };
  const token = opts.token === undefined ? getSession()?.token : opts.token;
  if (token) headers.authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
  let url = `/api/${service}${path.startsWith('/') ? path : `/${path}`}`;
  if (opts.query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const s = qs.toString();
    if (s) url += (url.includes('?') ? '&' : '?') + s;
  }

  let res: Response;
  try {
    res = await fetch(url, { method, headers, body, signal: opts.signal });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    noteFailure(sentTrace);
    throw new ApiError(`${serviceLabel[service]} service unavailable: it did not answer.`, 0, sentTrace, service, 'unavailable');
  }

  const traceId = res.headers.get('x-trace-id') ?? sentTrace;
  const type = res.headers.get('content-type') ?? '';
  const text = await res.text().catch(() => '');
  let data: any = null;
  let isJson = false;
  if (text) {
    try {
      data = JSON.parse(text);
      isJson = true;
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    noteFailure(traceId);
    if (!isJson && res.status >= 500) {
      throw new ApiError(`${serviceLabel[service]} service unavailable (HTTP ${res.status}).`, res.status, traceId, service, 'unavailable');
    }
    const message =
      (isJson && typeof data?.message === 'string' && data.message) ||
      (isJson && typeof data?.error === 'string' && data.error) ||
      `${serviceLabel[service]} refused the request (HTTP ${res.status}).`;
    throw new ApiError(message, res.status, traceId, service, isJson ? data?.error : undefined, isJson ? data?.details : undefined);
  }
  // A 200 HTML page means the request never reached a service (no proxy route): treat as down.
  if (!isJson && text && type.includes('text/html')) {
    noteFailure(traceId);
    throw new ApiError(`${serviceLabel[service]} service unavailable (no route).`, 503, traceId, service, 'unavailable');
  }
  return { status: res.status, data: data as T, traceId };
}

export async function api<T = any>(service: Service, path: string, opts: ApiOptions = {}): Promise<T> {
  return (await apiResponse<T>(service, path, opts)).data;
}

/* ---------- auth helpers ---------- */

export async function login(username: string, password: string): Promise<Session> {
  const r = await api<any>('registration', '/auth/login', { body: { username, password }, token: null });
  const s: Session = {
    token: r.token,
    role: r.role,
    username,
    candidateId: r.candidateId ?? null,
    departmentId: r.departmentId ?? null,
    hubId: r.hubId ?? null,
  };
  setSession(s);
  return s;
}

export async function register(username: string, password: string): Promise<Session> {
  const r = await api<any>('registration', '/auth/register', { body: { username, password }, token: null });
  const s: Session = { token: r.token, role: 'candidate', username, candidateId: r.candidateId ?? null };
  setSession(s);
  return s;
}

export function signOut(): void {
  setSession(null);
}

export const roleLabel: Record<Role, string> = {
  candidate: 'Candidate',
  controller: 'Controller of examinations',
  finance: 'Finance',
  expert: 'Subject expert',
  hub: 'Scanning hub',
  department: 'Department',
  helpdesk: 'Helpdesk',
  ops: 'Operations',
  invigilator: 'Invigilator',
};

export function homeFor(role: Role | undefined): string {
  switch (role) {
    case 'candidate': return '/candidate';
    case 'controller': return '/staff/controller';
    case 'finance': return '/staff/finance';
    case 'expert': return '/staff/expert';
    case 'hub': return '/staff/hub';
    case 'department': return '/staff/department';
    case 'helpdesk': return '/staff/helpdesk';
    case 'ops': return '/staff/ops';
    case 'invigilator': return '/staff/invigilator';
    default: return '/login';
  }
}
