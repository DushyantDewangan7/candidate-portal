import { sql } from 'drizzle-orm';
import type { Db, InvariantResult } from '@ph/platform';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);

  // I2. Trivially true (a seat is a row, a candidate holds at most one), checked anyway, also
  // against the declared size of each centre.
  const overCapacity = await q(sql`
    select count(*) as n from (
      select s.centre_id, s.shift_id from seats s join centres c on c.id = s.centre_id
      group by s.centre_id, s.shift_id, c.seats_per_shift
      having count(s.candidate_id) > count(*) or count(*) <> c.seats_per_shift) x`);

  // I3. Everyone the last completed FULL run saw holds exactly one seat (UNIQUE gives "at most").
  const lastFull = ((await db.execute(sql`
    select id, candidate_seq_max from allocation_runs
    where kind = 'FULL' and status = 'COMPLETED' order by finished_at desc, id desc limit 1`)) as any).rows[0];
  const unseated = lastFull
    ? await q(sql`
        select count(*) as n from candidates c
        where c.seq <= ${Number(lastFull.candidate_seq_max ?? 0)}
          and not exists (select 1 from seats s where s.candidate_id = c.candidate_id)`)
    : 0;
  const strangers = await q(sql`
    select count(*) as n from seats s
    where s.candidate_id is not null and not exists (select 1 from candidates c where c.candidate_id = s.candidate_id)`);

  const inCancelled = await q(sql`
    select count(*) as n from seats s join centres c on c.id = s.centre_id
    where c.cancelled_at is not null and s.candidate_id is not null`);

  const accessibilityUnmet = await q(sql`
    select count(*) as n from seats s join candidates c on c.candidate_id = s.candidate_id
    where (c.needs_ground_floor and not s.ground_floor) or (c.needs_scribe and not s.scribe_ok)`);

  // Determinism: FULL runs over the same input hash agree on the output hash.
  const divergent = await q(sql`
    select count(*) as n from (
      select input_hash from allocation_runs where kind = 'FULL' and status = 'COMPLETED'
      group by input_hash having count(distinct output_hash) > 1) x`);

  return [
    { id: 'exam-ops.capacity', name: 'No centre-shift holds more candidates than it has seats', ok: overCapacity === 0, detail: `${overCapacity} centre-shifts over capacity or with missing seat rows` },
    {
      id: 'exam-ops.one-seat-each',
      name: 'Every confirmed candidate holds exactly one seat once a full run has completed',
      ok: unseated === 0 && strangers === 0,
      detail: lastFull ? `${unseated} without a seat after ${lastFull.id}; ${strangers} seats held by unknown candidates` : 'no full run completed yet',
    },
    { id: 'exam-ops.no-cancelled-seats', name: 'Nobody is seated in a cancelled centre', ok: inCancelled === 0, detail: `${inCancelled} seated in cancelled centres` },
    { id: 'exam-ops.accessibility', name: 'Ground-floor and scribe needs are met by the seat held', ok: accessibilityUnmet === 0, detail: `${accessibilityUnmet} unmet` },
    { id: 'exam-ops.deterministic', name: 'Full runs on the same input give the same output', ok: divergent === 0, detail: `${divergent} input hashes with differing outputs` },
  ];
}
