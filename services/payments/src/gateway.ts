import { z } from 'zod';
import { currentTraceId, env, intEnv } from '@ph/platform';

/**
 * Client for the payment gateway (the simulator locally). Config is read on every call, so tests
 * can shorten the time-out on the object they passed in.
 */
export interface GatewayConfig {
  baseUrl: string;
  /** Where the gateway posts its callbacks: our own public URL. */
  callbackUrl: string;
  timeoutMs: number;
}

export function gatewayConfigFromEnv(): GatewayConfig {
  return {
    baseUrl: env('PAYMENT_GATEWAY_URL', 'http://localhost:4101'),
    callbackUrl: env('PAYMENTS_CALLBACK_URL', 'http://localhost:4002/gateway/callback'),
    timeoutMs: intEnv('PGW_TIMEOUT_MS', 5000),
  };
}

export const pgwSecret = () => env('PGW_SECRET', 'dev-only-pgw-secret');

/** No answer in time, or no answer at all: the charge may or may not have happened. */
export class GatewayUnavailable extends Error {
  constructor(message: string, public cause?: unknown) {
    super(message);
  }
}

const Capture = z.object({ gatewayTxnId: z.string().min(1), amountPaise: z.number().int() });
const ChargeAnswer = z.object({ attemptId: z.string(), status: z.enum(['SUCCESS', 'PENDING', 'FAILED']), gatewayTxnId: z.string().optional() });
const StatusAnswer = z.object({
  status: z.enum(['SUCCESS', 'PENDING', 'FAILED']),
  gatewayTxnId: z.string().optional(),
  captures: z.array(Capture).default([]),
});
const RefundAnswer = z.object({ refundId: z.string().min(1), amountPaise: z.number().int() });

export type Capture = z.infer<typeof Capture>;
export type ChargeAnswer = z.infer<typeof ChargeAnswer>;
/** UNKNOWN: the gateway has no record of the attempt (the charge request never reached it). */
export type StatusAnswer = z.infer<typeof StatusAnswer> | { status: 'UNKNOWN'; captures: Capture[]; gatewayTxnId?: undefined };
export type RefundAnswer = z.infer<typeof RefundAnswer>;

export interface GatewayClient {
  readonly callbackUrl: string;
  charge(req: { attemptId: string; orderId: string; amountPaise: number }): Promise<ChargeAnswer>;
  status(attemptId: string): Promise<StatusAnswer>;
  refund(req: { orderId: string; amountPaise: number; gatewayTxnId?: string }, idempotencyKey: string): Promise<RefundAnswer>;
}

export function gatewayClient(cfg: GatewayConfig = gatewayConfigFromEnv()): GatewayClient {
  async function call(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}) {
    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-trace-id': currentTraceId(), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      throw new GatewayUnavailable(`gateway ${method} ${path}: ${(err as Error).name === 'TimeoutError' ? 'timed out' : (err as Error).message}`, err);
    }
    const text = await res.text().catch(() => '');
    const json = text ? (JSON.parse(text) as unknown) : {};
    return { status: res.status, json };
  }

  return {
    get callbackUrl() {
      return cfg.callbackUrl;
    },
    async charge(req) {
      const r = await call('POST', '/charge', { ...req, callbackUrl: cfg.callbackUrl });
      if (r.status >= 500) throw new GatewayUnavailable(`gateway /charge answered ${r.status}`);
      if (r.status >= 400) return { attemptId: req.attemptId, status: 'FAILED' };
      return ChargeAnswer.parse(r.json);
    },
    async status(attemptId) {
      const r = await call('GET', `/status/${encodeURIComponent(attemptId)}`);
      if (r.status === 404) return { status: 'UNKNOWN', captures: [] };
      if (r.status !== 200) throw new GatewayUnavailable(`gateway /status answered ${r.status}`);
      return StatusAnswer.parse(r.json);
    },
    async refund(req, idempotencyKey) {
      const r = await call('POST', '/refund', req, { 'idempotency-key': idempotencyKey });
      if (r.status !== 200 && r.status !== 201) throw new GatewayUnavailable(`gateway /refund answered ${r.status}: ${JSON.stringify(r.json)}`);
      return RefundAnswer.parse(r.json);
    },
  };
}
