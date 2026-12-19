import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import { ZodError } from 'zod';
import { HttpError } from './http-error';
import { newTraceId, recordSpan, runWithTrace } from './trace';
import type { Logger } from './logger';

export { HttpError };

/**
 * Express app with the platform conventions: JSON bodies, a trace id on every request
 * (taken from `x-trace-id` or created) that follows the work into events and jobs, a health
 * check, and errors mapped to clean JSON.
 */
export function createApp(service: string, logger: Logger): Express {
  const app = express();
  app.disable('x-powered-by');
  // Behind nginx: take the client address from X-Forwarded-For (per-IP rate limits).
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    const incoming = req.header('x-trace-id');
    const traceId = incoming && /^tr_[a-z0-9]{6,32}$/.test(incoming) ? incoming : newTraceId();
    res.setHeader('x-trace-id', traceId);
    runWithTrace(traceId, () => {
      if (req.path !== '/health') recordSpan(`http:${req.method} ${req.path}`);
      next();
    });
  });
  app.use(express.json({ limit: '10mb' }));
  app.get('/health', (_req, res) => {
    res.json({ ok: true, service });
  });
  return app;
}

/** Call after routes are mounted. */
export function finishApp(app: Express, logger: Logger): void {
  app.use((_req: Request, _res: Response, next: NextFunction) => next(new HttpError(404, 'not_found', 'No such route')));
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, message: err.message, details: err.details });
      return;
    }
    if (err instanceof ZodError) {
      res.status(400).json({ error: 'invalid_request', message: 'Request did not validate', details: err.issues });
      return;
    }
    const e = err as any;
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid_json', message: 'Body is not valid JSON' });
      return;
    }
    logger.error({ err: e?.message, stack: e?.stack, path: req.path }, 'unhandled error');
    res.status(500).json({ error: 'internal', message: 'Something went wrong' });
  });
}

export function startHttp(app: Express, port: number, logger: Logger): Promise<Server> {
  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      logger.info({ port }, 'http listening');
      resolve(server);
    });
    // Longer than nginx's upstream keepalive (30 s), so nginx never reuses a socket we just closed.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
  });
}
