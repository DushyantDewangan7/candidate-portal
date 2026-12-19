import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { buckets, departmentIds, districtCodes } from '@ph/contracts';
import { appendEvent, clock, HttpError, mulberry32, requireAuth, s3, signToken, type Db } from '@ph/platform';
import { applications, users } from './schema';
import { hashPassword, verifyPassword } from './passwords';
import { confirmApplication } from './core';
import { DEMO_PASSWORD } from './staff';

const Login = z.object({ username: z.string().min(1), password: z.string().min(1) });
const Register = z.object({ username: z.string().min(3).max(64), password: z.string().min(6).max(128) });
const ApplicationBody = z.object({
  name: z.string().min(2).max(100),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().regex(/^\d{10}$/),
  hasWhatsapp: z.boolean(),
  districtPrefs: z
    .array(z.enum(districtCodes as [string, ...string[]]))
    .length(3)
    .refine((a) => new Set(a).size === 3, 'District preferences must be different'),
  deptPrefs: z.array(z.enum(departmentIds as [string, ...string[]])).min(1).max(3),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  waiverEligible: z.boolean(),
  photoBase64: z.string().min(10),
  photoContentType: z.enum(['image/png', 'image/jpeg', 'image/svg+xml']),
});
const PhotoBody = ApplicationBody.pick({ photoBase64: true, photoContentType: true });

const ext = (ct: string) => (ct === 'image/png' ? 'png' : ct === 'image/jpeg' ? 'jpg' : 'svg');

async function nextCandidateId(db: Db): Promise<string> {
  const r = await db.execute(sql`select nextval('candidate_no_seq') as n`);
  return `A${String((r as any).rows[0].n).padStart(7, '0')}`;
}

export function buildApi(db: Db): Router {
  const r = Router();

  r.post('/auth/login', async (req, res) => {
    const { username, password } = Login.parse(req.body);
    const [u] = await db.select().from(users).where(eq(users.username, username));
    if (!u || !verifyPassword(password, u.passwordHash)) throw new HttpError(401, 'bad_credentials', 'Wrong username or password');
    const token = signToken({
      sub: u.id,
      role: u.role as any,
      ...(u.candidateId ? { candidateId: u.candidateId } : {}),
      ...(u.departmentId ? { departmentId: u.departmentId } : {}),
      ...(u.hubId ? { hubId: u.hubId } : {}),
    });
    res.json({ token, role: u.role, candidateId: u.candidateId, departmentId: u.departmentId, hubId: u.hubId });
  });

  /** Candidate self-sign-up: creates the login and reserves an application number. */
  r.post('/auth/register', async (req, res) => {
    const { username, password } = Register.parse(req.body);
    const exists = await db.select({ id: users.id }).from(users).where(eq(users.username, username));
    if (exists.length) throw new HttpError(409, 'username_taken', 'That username is taken');
    const candidateId = await nextCandidateId(db);
    const id = randomUUID();
    await db.insert(users).values({ id, username, passwordHash: hashPassword(password), role: 'candidate', candidateId, createdAt: clock.nowIso() });
    res.status(201).json({ token: signToken({ sub: id, role: 'candidate', candidateId }), candidateId });
  });

  r.post('/applications', requireAuth('candidate'), async (req, res) => {
    const body = ApplicationBody.parse(req.body);
    const candidateId = req.user!.candidateId!;
    const existing = await db.select().from(applications).where(eq(applications.candidateId, candidateId));
    if (existing.length) throw new HttpError(409, 'already_applied', 'You have already applied', { application: existing[0] });
    const photoKey = `${candidateId}/v1.${ext(body.photoContentType)}`;
    // Photo first: if the database write then fails, an unreferenced photo is harmless.
    await s3.put(buckets.photos, photoKey, Buffer.from(body.photoBase64, 'base64'), body.photoContentType);
    const app = await db.transaction(async (tx) => {
      await tx.insert(applications).values({
        candidateId,
        name: body.name,
        dob: body.dob,
        phone: body.phone,
        hasWhatsapp: body.hasWhatsapp,
        districtPrefs: body.districtPrefs,
        deptPrefs: body.deptPrefs,
        needsGroundFloor: body.needsGroundFloor || body.needsScribe,
        needsScribe: body.needsScribe,
        waiverEligible: body.waiverEligible,
        status: 'SUBMITTED',
        photoKey,
        photoVersion: 1,
        submittedAt: clock.nowIso(),
      });
      if (body.waiverEligible) await confirmApplication(tx, candidateId, 'WAIVED');
      const [row] = await tx.select().from(applications).where(eq(applications.candidateId, candidateId));
      return row;
    });
    res.status(201).json(app);
  });

  r.get('/applications/me', requireAuth('candidate'), async (req, res) => {
    const [app] = await db.select().from(applications).where(eq(applications.candidateId, req.user!.candidateId!));
    if (!app) throw new HttpError(404, 'no_application', 'You have not applied yet');
    res.json(app);
  });

  /** Staff view of one application (helpdesk, controller). Never the photo itself. */
  r.get('/applications/:candidateId', requireAuth('helpdesk', 'controller', 'ops'), async (req, res) => {
    const [app] = await db.select().from(applications).where(eq(applications.candidateId, String(req.params.candidateId)));
    if (!app) throw new HttpError(404, 'not_found', 'No such application');
    res.json(app);
  });

  r.get('/applications/me/photo', requireAuth('candidate'), async (req, res) => {
    const [app] = await db.select().from(applications).where(eq(applications.candidateId, req.user!.candidateId!));
    if (!app) throw new HttpError(404, 'no_application', 'You have not applied yet');
    res.json({ url: await s3.presignGet(buckets.photos, app.photoKey), version: app.photoVersion });
  });

  /** New photo: bumps the version; once confirmed, announces PhotoUpdated so only that card is reissued. */
  r.put('/applications/me/photo', requireAuth('candidate'), async (req, res) => {
    const body = PhotoBody.parse(req.body);
    const candidateId = req.user!.candidateId!;
    const [app] = await db.select().from(applications).where(eq(applications.candidateId, candidateId));
    if (!app) throw new HttpError(404, 'no_application', 'You have not applied yet');
    const version = app.photoVersion + 1;
    const photoKey = `${candidateId}/v${version}.${ext(body.photoContentType)}`;
    await s3.put(buckets.photos, photoKey, Buffer.from(body.photoBase64, 'base64'), body.photoContentType);
    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .update(applications)
        .set({ photoKey, photoVersion: version })
        .where(and(eq(applications.candidateId, candidateId), eq(applications.photoVersion, app.photoVersion)))
        .returning();
      if (!rows.length) throw new HttpError(409, 'conflict', 'Photo changed at the same time; try again');
      if (rows[0].status === 'CONFIRMED') {
        await appendEvent(tx, {
          type: 'PhotoUpdated',
          aggregateId: `candidate:${candidateId}`,
          aggregateVersion: version,
          payload: { candidateId, photoKey, photoVersion: version },
        });
      }
      return rows[0];
    });
    res.json(updated);
  });

  /**
   * Demo data: creates `count` fictional candidates with applications, deterministically from
   * `seed`. About 8% are fee-waived (confirmed at once); the rest wait for FeePaid. Returns the
   * ids that still need a fee so the seed tool can pay through the payments service.
   */
  r.post('/internal/seed/candidates', requireAuth('ops'), async (req, res) => {
    const { count, seed, start } = z.object({ count: z.number().int().min(1).max(200_000), seed: z.number().int(), start: z.number().int().min(1).default(1) }).parse(req.body);
    const result = await seedCandidates(db, count, seed, start);
    res.json(result);
  });

  /** A sample of (candidateId, dob) pairs for the load test and the scenario runner. */
  r.get('/internal/sample', requireAuth('ops'), async (req, res) => {
    const count = Math.min(Number(req.query.count ?? 100), 10_000);
    const rows = await db
      .select({ candidateId: applications.candidateId, dob: applications.dob, name: applications.name })
      .from(applications)
      .where(eq(applications.status, 'CONFIRMED'))
      .orderBy(applications.candidateId)
      .limit(count);
    res.json({ candidates: rows });
  });

  /** Counts for the seed tool and ops. */
  r.get('/internal/stats', requireAuth('ops', 'controller'), async (_req, res) => {
    const rows = await db.execute(sql`select status, count(*)::int as n from applications group by status`);
    res.json(Object.fromEntries((rows as any).rows.map((x: any) => [x.status, x.n])));
  });

  return r;
}

const FIRST = ['Aarav', 'Kavya', 'Rohan', 'Ananya', 'Vikram', 'Meera', 'Arjun', 'Diya', 'Karthik', 'Isha', 'Nikhil', 'Pooja', 'Rahul', 'Sneha', 'Suresh', 'Lakshmi', 'Manoj', 'Divya', 'Prakash', 'Asha'];
const LAST = ['Rao', 'Menon', 'Iyer', 'Reddy', 'Nair', 'Shetty', 'Kulkarni', 'Hegde', 'Gowda', 'Pillai', 'Bhat', 'Joshi', 'Naidu', 'Patil', 'Varma'];
const PLACEHOLDER_PHOTO = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="150"><rect width="120" height="150" fill="#e4ddcc"/><circle cx="60" cy="55" r="28" fill="#4d4940"/><rect x="22" y="95" width="76" height="45" rx="20" fill="#4d4940"/></svg>';

export async function seedCandidates(db: Db, count: number, seed: number, start = 1) {
  const rng = mulberry32(seed);
  const pick = <T>(a: T[]) => a[Math.floor(rng() * a.length)];
  // Every seeded candidate shares the demo password, so hash it once.
  const passwordHash = hashPassword(DEMO_PASSWORD, 'seed-salt');
  await s3.put(buckets.photos, 'seed/placeholder.svg', PLACEHOLDER_PHOTO, 'image/svg+xml');
  const base = new Date('2026-10-01T04:30:00.000Z').getTime();
  const toPay: string[] = [];
  const waived: string[] = [];
  const BATCH = 1000;
  for (let off = 0; off < count; off += BATCH) {
    const n = Math.min(BATCH, count - off);
    const userRows: (typeof users.$inferInsert)[] = [];
    const appRows: (typeof applications.$inferInsert)[] = [];
    for (let i = 0; i < n; i++) {
      const no = start + off + i;
      const candidateId = `C${String(no).padStart(7, '0')}`;
      const prefs = new Set<string>();
      while (prefs.size < 3) prefs.add(pick(districtCodes));
      const depts = new Set<string>();
      const nd = 1 + Math.floor(rng() * 3);
      while (depts.size < nd) depts.add(pick(departmentIds));
      const accessible = rng() < 0.0015 * 4; // a little above the real share so the demo shows it
      const scribe = accessible && rng() < 0.3;
      const isWaived = rng() < 0.08;
      const year = 1990 + Math.floor(rng() * 14);
      const month = 1 + Math.floor(rng() * 12);
      const day = 1 + Math.floor(rng() * 28);
      userRows.push({ id: `u-${candidateId}`, username: `cand${String(no).padStart(6, '0')}`, passwordHash, role: 'candidate', candidateId, createdAt: clock.nowIso() });
      appRows.push({
        candidateId,
        name: `${pick(FIRST)} ${pick(LAST)}`,
        dob: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        phone: `9${String(Math.floor(rng() * 1e9)).padStart(9, '0')}`,
        hasWhatsapp: rng() < 0.85,
        districtPrefs: [...prefs],
        deptPrefs: [...depts],
        needsGroundFloor: accessible,
        needsScribe: scribe,
        waiverEligible: isWaived,
        status: 'SUBMITTED' as const,
        photoKey: 'seed/placeholder.svg',
        photoVersion: 1,
        // Spread application times over 30 days; ties broken by id in allocation.
        submittedAt: new Date(base + Math.floor(rng() * 30 * 86400_000)).toISOString(),
      });
      (isWaived ? waived : toPay).push(candidateId);
    }
    await db.transaction(async (tx) => {
      await tx.insert(users).values(userRows).onConflictDoNothing();
      await tx.insert(applications).values(appRows).onConflictDoNothing();
      for (const row of appRows) if (row.waiverEligible) await confirmApplication(tx, row.candidateId, 'WAIVED');
    });
  }
  return { created: count, waived: waived.length, toPay };
}
