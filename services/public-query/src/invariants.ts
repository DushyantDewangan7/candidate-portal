import { inArray, sql } from 'drizzle-orm';
import { clock, type Db, type InvariantResult } from '@ph/platform';
import { revisions } from './schema';
import { visibleRevisions } from './core';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const rows = async (s: ReturnType<typeof sql>) => ((await db.execute(s)) as any).rows as any[];

  const incomplete = await rows(sql`
    select r.revision_no, r.count, (select count(*) from results x where x.revision_no = r.revision_no) as n
    from revisions r where r.loaded
      and r.count is distinct from (select count(*) from results x where x.revision_no = r.revision_no)`);

  const [{ n: twoValid }] = await rows(sql`
    select count(*) as n from (select candidate_id from cards where status = 'VALID' group by candidate_id having count(*) > 1) d`);

  // Ask the selection function what it would serve now, then check each against fresh rows.
  const now = clock.now();
  const served = await visibleRevisions(db, now);
  const fresh = served.length ? await db.select().from(revisions).where(inArray(revisions.revisionNo, served.map((s) => s.revisionNo))) : [];
  const early = served.filter((s) => {
    const f = fresh.find((x) => x.revisionNo === s.revisionNo);
    return !f || !f.armed || !f.loaded || !f.visibleFrom || new Date(f.visibleFrom).getTime() > now.getTime();
  });

  return [
    {
      id: 'public-query.revision-complete',
      name: 'Every loaded revision has all its result rows',
      ok: incomplete.length === 0,
      detail: incomplete.length ? incomplete.map((r) => `rev ${r.revision_no}: ${r.n}/${r.count}`).join(', ') : `${served.length} visible`,
    },
    {
      id: 'public-query.one-valid-card',
      name: 'No candidate has two valid admit cards',
      ok: Number(twoValid) === 0,
      detail: `${twoValid} candidates with more than one`,
    },
    {
      id: 'public-query.not-early',
      name: 'No revision is served before its minute, or while disarmed',
      ok: early.length === 0,
      detail: early.length ? `served early: ${early.map((e) => e.revisionNo).join(', ')}` : `checked at ${now.toISOString()}`,
    },
  ];
}
