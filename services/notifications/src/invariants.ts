import { sql } from 'drizzle-orm';
import { clock, type Db, type InvariantResult } from '@ph/platform';
import { SETTLE_WITHIN_MS } from './core';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);
  // Structural (UNIQUE(intent_id, channel)), checked anyway.
  const twiceOnChannel = await q(sql`
    select count(*) as n from (select intent_id, channel from attempts group by 1, 2 having count(*) > 1) d`);
  const cutoff = new Date(clock.now().getTime() - SETTLE_WITHIN_MS).toISOString();
  const unsettled = await q(sql`
    select count(*) as n from intents
    where release_at <= ${cutoff}::timestamptz and status not in ('DELIVERED', 'EXHAUSTED', 'CANCELLED')`);
  // Per department the delivered seqs are exactly 1..k: max(seq) = count and min = 1.
  const gappy = await q(sql`
    select count(*) as n from (
      select department_id from dept_deliveries where status = 'DELIVERED'
      group by department_id having max(seq) <> count(*) or min(seq) <> 1) d`);
  return [
    { id: 'notifications.once-per-channel', name: 'No notification sent twice on one channel', ok: twiceOnChannel === 0, detail: `${twiceOnChannel} duplicated` },
    {
      id: 'notifications.settled',
      name: 'Every notification released over 45 min ago is delivered, exhausted (portal shows it) or cancelled',
      ok: unsettled === 0,
      detail: `${unsettled} still in flight`,
    },
    { id: 'notifications.department-order', name: 'Each department received seqs 1..k with no gap', ok: gappy === 0, detail: `${gappy} departments with a gap` },
  ];
}
