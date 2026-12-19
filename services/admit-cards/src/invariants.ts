import { sql } from 'drizzle-orm';
import { queues } from '@ph/contracts';
import { queue, type Db, type InvariantResult } from '@ph/platform';
import { urgentJobId } from './core';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);
  const multipleIssued = await q(sql`
    select count(*) as n from (select candidate_id from cards where status = 'ISSUED' group by candidate_id having count(*) > 1) d`);
  const duplicateVersions = await q(sql`
    select count(*) as n from (select candidate_id, version from cards group by candidate_id, version having count(*) > 1) d`);
  const completedRuns = await q(sql`select count(*) as n from runs where status = 'COMPLETED'`);
  // After a completed run, every confirmed candidate with a seat holds a card printed from their
  // current seat and photo, or is in flight: a pending task of a running bulk run, or a live job on
  // the urgent queue. A gap with neither is a candidate the system has forgotten.
  let gaps = 0;
  if (completedRuns) {
    const rows = ((await db.execute(sql`
      select c.candidate_id, c.photo_version, c.seat_version from candidates c
      where c.seat_version > 0 and c.name is not null
        and not exists (
          select 1 from cards k where k.candidate_id = c.candidate_id and k.status = 'ISSUED'
            and k.photo_version = c.photo_version and k.seat_version = c.seat_version)
        and not exists (
          select 1 from tasks t join runs r on r.id = t.run_id
          where t.candidate_id = c.candidate_id and t.status = 'PENDING' and r.status = 'RUNNING')
      limit 2001`)) as any).rows as Array<{ candidate_id: string; photo_version: number; seat_version: number }>;
    if (rows.length > 2000) gaps = rows.length;
    else {
      const urgent = queue(queues.admitCardUrgent);
      for (const r of rows) {
        const job = await urgent.getJob(urgentJobId(r.candidate_id, r.photo_version, r.seat_version));
        const state = job ? await job.getState() : 'missing';
        if (!['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'].includes(state)) gaps++;
      }
    }
  }
  const issuedSilent = await q(sql`
    select count(*) as n from cards k where not exists (
      select 1 from outbox o where o.type = 'AdmitCardIssued' and o.aggregate_id = 'card:' || k.id::text)`);
  const revokedSilent = await q(sql`
    select count(*) as n from cards k where k.status = 'REVOKED' and not exists (
      select 1 from outbox o where o.type = 'AdmitCardRevoked' and o.aggregate_id = 'card:' || k.id::text)`);
  return [
    { id: 'admit-cards.one-issued', name: 'At most one ISSUED card per candidate', ok: multipleIssued === 0, detail: `${multipleIssued} candidates with more than one` },
    { id: 'admit-cards.no-duplicate-versions', name: 'No (candidate, version) printed twice', ok: duplicateVersions === 0, detail: `${duplicateVersions} duplicated` },
    {
      id: 'admit-cards.no-gaps',
      name: 'After a completed run every candidate with a seat has a current card, or one is being made',
      ok: gaps === 0,
      detail: completedRuns ? `${gaps} without a current card and nothing in flight` : 'no completed run yet',
    },
    { id: 'admit-cards.issued-announced', name: 'Every card has an AdmitCardIssued event', ok: issuedSilent === 0, detail: `${issuedSilent} missing` },
    { id: 'admit-cards.revoked-announced', name: 'Every revoked card has an AdmitCardRevoked event', ok: revokedSilent === 0, detail: `${revokedSilent} missing` },
  ];
}
