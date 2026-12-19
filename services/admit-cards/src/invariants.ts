import { sql } from 'drizzle-orm';
import type { Db, InvariantResult } from '@ph/platform';

export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);
  const multipleIssued = await q(sql`
    select count(*) as n from (select candidate_id from cards where status = 'ISSUED' group by candidate_id having count(*) > 1) d`);
  const duplicateVersions = await q(sql`
    select count(*) as n from (select candidate_id, version from cards group by candidate_id, version having count(*) > 1) d`);
  const completedRuns = await q(sql`select count(*) as n from runs where status = 'COMPLETED'`);
  // After a completed run, every confirmed candidate with a seat holds a card printed from their
  // current seat and photo. A reissue in flight shows here until the urgent worker catches up.
  const gaps = completedRuns
    ? await q(sql`
        select count(*) as n from candidates c
        where c.seat_version > 0 and c.name is not null
          and not exists (
            select 1 from cards k where k.candidate_id = c.candidate_id and k.status = 'ISSUED'
              and k.photo_version = c.photo_version and k.seat_version = c.seat_version)`)
    : 0;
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
      name: 'After a completed run every candidate with a seat has a current card',
      ok: gaps === 0,
      detail: completedRuns ? `${gaps} without a current card` : 'no completed run yet',
    },
    { id: 'admit-cards.issued-announced', name: 'Every card has an AdmitCardIssued event', ok: issuedSilent === 0, detail: `${issuedSilent} missing` },
    { id: 'admit-cards.revoked-announced', name: 'Every revoked card has an AdmitCardRevoked event', ok: revokedSilent === 0, detail: `${revokedSilent} missing` },
  ];
}
