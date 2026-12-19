import { sql } from 'drizzle-orm';
import type { Db, InvariantResult } from '@ph/platform';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);
  const confirmedWithoutEvent = await q(sql`
    select count(*) as n from applications a
    where a.status = 'CONFIRMED'
      and not exists (select 1 from outbox o where o.type = 'ApplicationConfirmed' and o.aggregate_id = 'candidate:' || a.candidate_id)`);
  const confirmedTwice = await q(sql`
    select count(*) as n from (
      select aggregate_id from outbox where type = 'ApplicationConfirmed' group by aggregate_id having count(*) > 1) d`);
  return [
    { id: 'registration.confirmed-announced', name: 'Every confirmed application was announced', ok: confirmedWithoutEvent === 0, detail: `${confirmedWithoutEvent} missing` },
    { id: 'registration.confirmed-once', name: 'No application confirmed twice', ok: confirmedTwice === 0, detail: `${confirmedTwice} duplicated` },
  ];
}
