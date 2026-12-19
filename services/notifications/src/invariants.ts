import { sql } from 'drizzle-orm';
import { clock, type Db, type InvariantResult } from '@ph/platform';
import { SETTLE_WITHIN_MS } from './core';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);
  // Structural (UNIQUE(intent_id, channel)), checked anyway.
  const twiceOnChannel = await q(sql`
    select count(*) as n from (select intent_id, channel from attempts group by 1, 2 having count(*) > 1) d`);
  const cutoff = new Date(clock.now().getTime() - SETTLE_WITHIN_MS).toISOString();
  // Forgotten = released long ago, not settled, and no channel is trying any more. A message still
  // queued behind a vendor's rate limit, or sent and inside its receipt time-out, is in flight.
  const unsettled = await q(sql`
    select count(*) as n from intents i
    where i.release_at <= ${cutoff}::timestamptz and i.status not in ('DELIVERED', 'EXHAUSTED', 'CANCELLED')
      and not exists (select 1 from attempts a where a.intent_id = i.id and a.status in ('QUEUED', 'SENT'))`);
  // Per department the delivered seqs are exactly 1..k: max(seq) = count and min = 1.
  const gappy = await q(sql`
    select count(*) as n from (
      select department_id from dept_deliveries where status = 'DELIVERED'
      group by department_id having max(seq) <> count(*) or min(seq) <> 1) d`);
  return [
    { id: 'notifications.once-per-channel', name: 'No notification sent twice on one channel', ok: twiceOnChannel === 0, detail: `${twiceOnChannel} duplicated` },
    {
      id: 'notifications.settled',
      name: 'No released notification is forgotten: each is delivered, exhausted (portal shows it), cancelled, or still being tried on a channel',
      ok: unsettled === 0,
      detail: `${unsettled} forgotten`,
    },
    { id: 'notifications.department-order', name: 'Each department received seqs 1..k with no gap', ok: gappy === 0, detail: `${gappy} departments with a gap` },
  ];
}
