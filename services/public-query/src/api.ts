import { Router, type Response } from 'express';
import { z } from 'zod';
import { assertSelfOr, HttpError, intEnv, requireAuth, verifyQrToken, type Db } from '@ph/platform';
import { cardStatus, lookupResult, upcomingVisibleFrom, verifyCard, visibleRevisions } from './core';
import { rateLimit } from './ratelimit';
import { rebuild } from './rebuild';

const Lookup = z.object({
  rollNo: z.string().trim().min(1).max(32),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/** Staff who may look at any candidate's card status and result (never photo or sheet). */
const STAFF = ['helpdesk', 'controller', 'ops'] as const;

/** Results must not be kept by browsers or proxies: a cached "not yet" or a cached result would be wrong later. */
const noStore = (res: Response) => res.setHeader('Cache-Control', 'no-store');

/**
 * Every route answers from this service's own tables and Redis. None calls another service, so
 * lookups keep working while scoring or admit-cards are down (S12). Only the ops rebuild reads
 * the producers' feeds.
 */
export function buildApi(db: Db, opts: { ratePerMin?: number } = {}): Router {
  const r = Router();
  const ratePerMin = () => opts.ratePerMin ?? intEnv('RESULTS_RATE_PER_MIN', 60);

  /** Public QR check. The token is `<cardId>.<hmac>`; a bad signature looks like an unknown card. */
  r.get('/verify/:token', async (req, res) => {
    const cardId = verifyQrToken(String(req.params.token));
    const card = cardId ? await verifyCard(db, cardId) : null;
    if (!card) throw new HttpError(404, 'unknown_card', 'This QR code does not match any admit card');
    noStore(res);
    res.json(card);
  });

  r.get('/cards/:candidateId/status', requireAuth(), async (req, res) => {
    const candidateId = String(req.params.candidateId);
    assertSelfOr(req.user, candidateId, [...STAFF]);
    res.json(await cardStatus(db, candidateId));
  });

  /** Public result lookup by roll number and date of birth. */
  r.post('/results/lookup', rateLimit('lookup', ratePerMin), async (req, res) => {
    const body = Lookup.parse(req.body);
    noStore(res);
    res.json(await lookupResult(db, body.rollNo, body.dob));
  });

  r.get('/results/me', requireAuth('candidate'), async (req, res) => {
    noStore(res);
    res.json(await lookupResult(db, req.user!.candidateId!));
  });

  r.get('/results/:candidateId', requireAuth(), async (req, res) => {
    const candidateId = String(req.params.candidateId);
    assertSelfOr(req.user, candidateId, [...STAFF]);
    noStore(res);
    res.json(await lookupResult(db, candidateId));
  });

  /** Published revisions with their reasons (I7), and when the next one is due if one is armed. */
  r.get('/revisions', async (_req, res) => {
    const visible = await visibleRevisions(db);
    noStore(res);
    res.json({
      revisions: visible.map((v) => ({
        revisionNo: v.revisionNo, reason: v.reason, publishedAt: v.visibleFrom, normalisationVersion: v.normalisationVersion,
        keyVersions: v.keyVersions, meritHash: v.meritHash, count: v.count,
      })),
      next: await upcomingVisibleFrom(db),
    });
  });

  r.post('/internal/rebuild', requireAuth('ops'), async (_req, res) => {
    res.json(await rebuild(db));
  });

  return r;
}
