import { sql } from 'drizzle-orm';
import type { Db, InvariantResult } from '@ph/platform';
import { revisions } from './schema';
import { storedMeritHash } from './publication';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);

  const scoredTwice = await q(sql`
    select count(*) as n from (select sheet_id, key_version_id from sheet_scores group by 1, 2 having count(*) > 1) d`);

  const running = await q(sql`select count(*) as n from rescoring_runs where status = 'RUNNING'`);
  const unscored = running
    ? 0
    : await q(sql`
        with lk as (select distinct on (shift_id) id, shift_id from answer_keys order by shift_id, version desc)
        select count(*) as n from sheets s join lk on lk.shift_id = s.shift_id
        where s.status = 'ACTIVE'
          and not exists (select 1 from sheet_scores sc where sc.sheet_id = s.sheet_id and sc.key_version_id = lk.id)`);

  const countMismatch = await q(sql`
    select count(*) as n from revisions r
    where r.count <> (select count(*) from results x where x.revision_no = r.revision_no)`);

  const revs = await db.select({ revisionNo: revisions.revisionNo, meritHash: revisions.meritHash }).from(revisions);
  const badHash: number[] = [];
  for (const r of revs) if ((await storedMeritHash(db, r.revisionNo)).hash !== r.meritHash) badHash.push(r.revisionNo);

  const publishedUnannounced = await q(sql`
    select count(*) as n from revisions r
    where r.status = 'PUBLISHED'
      and not exists (select 1 from outbox o where o.type = 'ResultRevisionStaged' and o.aggregate_id = 'revision:' || r.revision_no)`);

  const decidedUnannounced = await q(sql`
    select count(*) as n from objections ob
    where ob.status in ('UPHELD', 'REJECTED')
      and not exists (
        select 1 from outbox o, jsonb_array_elements(o.payload -> 'decisions') d
        where o.type = 'ObjectionsDecided' and d ->> 'objectionId' = ob.id)`);

  return [
    { id: 'scoring.scored-once', name: 'No sheet is scored twice on the same key version', ok: scoredTwice === 0, detail: `${scoredTwice} duplicated` },
    {
      id: 'scoring.active-scored',
      name: 'Every active sheet has a score on its shift’s latest key (once no rescoring run is running)',
      ok: unscored === 0,
      detail: running ? `${running} run(s) in progress; checked when they finish` : `${unscored} unscored`,
    },
    { id: 'scoring.revision-count', name: 'Every revision has exactly `count` result rows', ok: countMismatch === 0, detail: `${countMismatch} mismatched` },
    { id: 'scoring.merit-hash', name: 'Every revision’s merit hash recomputes from its stored results', ok: badHash.length === 0, detail: badHash.length ? `revisions ${badHash.join(', ')}` : `${revs.length} checked` },
    { id: 'scoring.published-announced', name: 'No published revision lacks a ResultRevisionStaged event', ok: publishedUnannounced === 0, detail: `${publishedUnannounced} missing` },
    { id: 'scoring.decisions-announced', name: 'Every decided objection was announced in ObjectionsDecided', ok: decidedUnannounced === 0, detail: `${decidedUnannounced} missing` },
  ];
}
