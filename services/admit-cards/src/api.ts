import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { assertSelfOr, clock, getRedis, HttpError, intEnv, requireAuth, type Db } from '@ph/platform';
import { cardStatus } from './core';
import { createRun, listRuns, runSummary, sweep } from './runs';

const RunBody = z.object({ chunkSize: z.number().int().min(1).max(1000).optional() }).default({});

/**
 * Per-candidate fixed window in Redis (S6: thousands polling while generation runs). Over the
 * limit → 429 with Retry-After instead of extra load on the database.
 */
function perCandidateLimit(max: number, windowSec: number): RequestHandler {
  return async (req, res, next) => {
    const who = req.user?.candidateId ?? req.ip ?? 'anon';
    const windowNo = Math.floor(clock.now().getTime() / 1000 / windowSec);
    const key = `rl:admit-cards:me:${who}:${windowNo}`;
    try {
      const [[, n]] = (await getRedis().multi().incr(key).expire(key, windowSec * 2).exec()) as [[unknown, number]];
      if (n > max) {
        res.setHeader('Retry-After', String(windowSec));
        return next(new HttpError(429, 'rate_limited', 'Too many requests; try again shortly'));
      }
    } catch {
      /* the limiter never blocks the card when Redis is briefly unavailable */
    }
    next();
  };
}

export function buildApi(db: Db): Router {
  const r = Router();

  /** Bulk generation for everyone with a seat and no current card (S4). */
  r.post('/runs', requireAuth('controller', 'ops'), async (req, res) => {
    const body = RunBody.parse(req.body ?? {});
    const run = await createRun(db, { chunkSize: body.chunkSize, requestedBy: req.user!.sub });
    res.status(202).json(await runSummary(db, run.id));
  });

  r.get('/runs', requireAuth('controller', 'ops', 'helpdesk'), async (_req, res) => {
    res.json({ runs: await listRuns(db) });
  });

  r.get('/runs/:id', requireAuth('controller', 'ops', 'helpdesk'), async (req, res) => {
    const id = String(req.params.id);
    if (!z.uuid().safeParse(id).success) throw new HttpError(404, 'not_found', 'No such run');
    const summary = await runSummary(db, id);
    if (!summary) throw new HttpError(404, 'not_found', 'No such run');
    res.json(summary);
  });

  /** The candidate's own card: status and a short-lived download link for the current version only. */
  r.get('/cards/me', requireAuth('candidate'), perCandidateLimit(intEnv('ADMIT_CARD_ME_LIMIT', 60), 60), async (req, res) => {
    res.json(await cardStatus(db, req.user!.candidateId!, true));
  });

  /** Staff view (helpdesk, controller, ops): status and history, never a download link. */
  r.get('/cards/:candidateId', requireAuth(), async (req, res) => {
    const candidateId = String(req.params.candidateId);
    assertSelfOr(req.user, candidateId, ['helpdesk', 'controller', 'ops']);
    res.json(await cardStatus(db, candidateId, false));
  });

  /** Counts for the runner and the controller: how many seats this service knows, how many cards are current. */
  r.get('/stats', requireAuth('controller', 'ops', 'helpdesk'), async (_req, res) => {
    const one = async (q: ReturnType<typeof sql>) => Number(((await db.execute(q)) as any).rows[0].n);
    res.json({
      candidates: await one(sql`select count(*) as n from candidates`),
      seated: await one(sql`select count(*) as n from candidates where seat_version > 0`),
      issued: await one(sql`select count(*) as n from cards where status = 'ISSUED'`),
    });
  });

  /** Runs the sweeper now (the scenario runner calls this instead of waiting 30 s). */
  r.post('/internal/sweep', requireAuth('ops'), async (_req, res) => {
    res.json(await sweep(db));
  });

  return r;
}
