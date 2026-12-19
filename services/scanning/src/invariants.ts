import { sql } from 'drizzle-orm';
import type { Db, InvariantResult } from '@ph/platform';

/**
 * I4 on the scanning side: no sheet lost (every manifest serial is either listed missing or
 * stored once) and none announced for scoring twice (one SheetCaptured per capture).
 * "Since its last flag": a sheet flagged (conflict, absence) and later resolved by a person is
 * captured again, which scoring upserts on the same sheetId.
 */
export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);

  const serialTwice = await q(sql`
    select count(*) as n from (select serial from sheets group by serial having count(*) > 1) d`);
  // Missing = no stored sheet and no recorded conflict with the manifest's hash; anything else is
  // accounted for by exactly one record. Also: nothing is stored that no manifest declared.
  const doubleAccounted = await q(sql`
    select count(*) as n from manifest_entries e
    where (select count(*) from sheets s where s.serial = e.serial and s.sha256 = e.sha256)
        + (select count(*) from sheet_conflicts c where c.serial = e.serial and c.new_sha = e.sha256) > 1`);
  const undeclared = await q(sql`
    select count(*) as n from sheets s
    where not exists (select 1 from manifest_entries e where e.serial = s.serial and e.sha256 = s.sha256)`);
  const capturedAfterFlag = await q(sql`
    with last_flag as (select payload->>'sheetId' as sid, max(seq) as seq from outbox where type = 'SheetFlagged' group by 1),
         last_cap as (select payload->>'sheetId' as sid, max(seq) as seq from outbox where type = 'SheetCaptured' group by 1)
    select count(*) as n from sheets s
    join last_cap c on c.sid = s.sheet_id
    left join last_flag f on f.sid = s.sheet_id
    where s.status in ('QUARANTINED', 'REVIEW', 'FLAGGED') and c.seq > coalesce(f.seq, 0)`);
  // One pass over the outbox (grouped), not one outbox scan per sheet.
  const capturedNotOnce = await q(sql`
    with last_flag as (select payload->>'sheetId' as sid, max(seq) as seq from outbox where type = 'SheetFlagged' group by 1),
         caps as (
           select c.payload->>'sheetId' as sid, count(*) as n
           from outbox c left join last_flag f on f.sid = c.payload->>'sheetId'
           where c.type = 'SheetCaptured' and c.seq > coalesce(f.seq, 0)
           group by 1)
    select count(*) as n from sheets s
    left join caps k on k.sid = s.sheet_id
    where s.status = 'CAPTURED' and coalesce(k.n, 0) <> 1`);

  return [
    { id: 'scanning.serial-once', name: 'No sheet serial stored twice', ok: serialTwice === 0, detail: `${serialTwice} duplicated` },
    {
      id: 'scanning.manifest-accounted',
      name: 'Every manifest serial is missing or stored exactly once; nothing stored outside a manifest',
      ok: doubleAccounted === 0 && undeclared === 0,
      detail: `${doubleAccounted} double-accounted, ${undeclared} undeclared`,
    },
    {
      id: 'scanning.no-capture-after-flag',
      name: 'No quarantined, in-review or flagged sheet was captured after its flag',
      ok: capturedAfterFlag === 0,
      detail: `${capturedAfterFlag} captured after flag`,
    },
    { id: 'scanning.captured-once', name: 'Every captured sheet has exactly one SheetCaptured', ok: capturedNotOnce === 0, detail: `${capturedNotOnce} not exactly once` },
  ];
}
