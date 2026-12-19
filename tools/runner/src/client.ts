import { newTraceId, serviceUrl } from '@ph/platform';
import type { ServiceName } from '@ph/contracts';

export type Sim = 'sim:payment-gateway' | 'sim:sms' | 'sim:whatsapp' | 'sim:department' | 'sim:hub';
export type Target = ServiceName | 'ops' | Sim;

const simEnv: Record<Sim, [string, number]> = {
  'sim:payment-gateway': ['PAYMENT_GATEWAY_URL', 4101],
  'sim:sms': ['SMS_URL', 4102],
  'sim:whatsapp': ['WHATSAPP_URL', 4103],
  'sim:department': ['DEPARTMENT_URL', 4104],
  'sim:hub': ['HUB_URL', 4105],
};

export function baseUrl(t: Target): string {
  if (t.startsWith('sim:')) {
    const [envName, port] = simEnv[t as Sim];
    return process.env[envName] ?? `http://localhost:${port}`;
  }
  return serviceUrl(t as ServiceName | 'ops');
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: any,
    public traceId: string,
    message: string,
  ) {
    super(message);
  }
}

/** Calls a service's public HTTP API, tagging every request with a trace id. */
export class Api {
  lastTraceId = '';
  constructor(
    public token?: string,
    private traceId?: string,
  ) {}

  withTrace(traceId: string): Api {
    return new Api(this.token, traceId);
  }

  async call<T = any>(service: Target, method: string, path: string, body?: unknown, raw?: { contentType: string; data: Buffer | string }): Promise<T> {
    const traceId = this.traceId ?? newTraceId();
    this.lastTraceId = traceId;
    const headers: Record<string, string> = { 'x-trace-id': traceId };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let payload: BodyInit | undefined;
    if (raw) {
      headers['content-type'] = raw.contentType;
      payload = raw.data as any;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl(service)}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    let json: any = text;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw new ApiError(res.status, json, traceId, `${method} ${service}${path} → ${res.status} ${json?.message ?? text.slice(0, 200)} (trace ${traceId})`);
    return json as T;
  }

  get<T = any>(s: Target, p: string) {
    return this.call<T>(s, 'GET', p);
  }
  post<T = any>(s: Target, p: string, b?: unknown) {
    return this.call<T>(s, 'POST', p, b ?? {});
  }
  put<T = any>(s: Target, p: string, b?: unknown) {
    return this.call<T>(s, 'PUT', p, b ?? {});
  }
  del<T = any>(s: Target, p: string) {
    return this.call<T>(s, 'DELETE', p);
  }
}

const tokens = new Map<string, string>();

/** Logs in through the registration service as a demo user (password demo123). */
export async function loginAs(username: string, password = 'demo123'): Promise<Api> {
  const cached = tokens.get(username);
  if (cached) return new Api(cached);
  const res = await new Api().post<{ token: string }>('registration', '/auth/login', { username, password });
  tokens.set(username, res.token);
  return new Api(res.token);
}
