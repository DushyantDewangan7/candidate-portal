import { sql } from 'drizzle-orm';
import type { Db, InvariantResult } from '@ph/platform';
import { EXAM_FEE_PAISE } from './core';

/** I1 on payments' own data: fee charged once, upheld objection refunded once, and every change announced. */
export async function checkInvariants(db: Db): Promise<InvariantResult[]> {
  const q = async (s: ReturnType<typeof sql>) => Number(((await db.execute(s)) as any).rows[0].n);

  const multiCharge = await q(sql`
    select count(*) as n from (select order_id from ledger where kind = 'CHARGE' group by order_id having count(*) > 1) d`);
  const paidWithoutCharge = await q(sql`
    select count(*) as n from fee_orders o
    where (o.status = 'PAID') <> exists (select 1 from ledger l where l.order_id = o.id and l.kind = 'CHARGE')`);

  const overCharged = await q(sql`
    select count(*) as n from (
      select o.candidate_id
      from ledger l join fee_orders o on o.id = l.order_id
      where o.purpose = 'EXAM_FEE'
      group by o.candidate_id
      having sum(case l.kind when 'CHARGE' then l.amount_paise when 'DUPLICATE_CAPTURE' then l.amount_paise
                             when 'DUPLICATE_REFUND' then -l.amount_paise else 0 end) > ${EXAM_FEE_PAISE}) d`);
  const refundsOutstanding = await q(sql`select count(*) as n from refunds where kind = 'DUPLICATE' and status = 'PENDING'`);

  const paidNotAnnouncedOnce = await q(sql`
    with ev as (
      select payload->>'orderId' as order_id, count(*) as c from outbox
      where type in ('FeePaid', 'ObjectionFeePaid') group by 1)
    select (select count(*) from fee_orders o left join ev on ev.order_id = o.id where o.status = 'PAID' and coalesce(ev.c, 0) <> 1)
         + (select count(*) from ev left join fee_orders o on o.id = ev.order_id where o.id is null or o.status <> 'PAID') as n`);

  const refundedTwice = await q(sql`
    select (select count(*) from (select payload->>'objectionId' from outbox where type = 'RefundIssued' group by 1 having count(*) > 1) a)
         + (select count(*) from (select order_id from ledger where kind = 'OBJECTION_REFUND' group by order_id having count(*) > 1) b) as n`);

  const doneNotAnnounced = await q(sql`
    select count(*) as n from refunds r
    where r.kind = 'OBJECTION' and r.status = 'DONE'
      and not exists (select 1 from outbox o where o.type = 'RefundIssued' and o.payload->>'objectionId' = r.objection_id)`);
  const doneNotInLedger = await q(sql`
    select count(*) as n from refunds r
    where r.status = 'DONE' and not exists (
      select 1 from ledger l where l.order_id = r.order_id
        and ((r.kind = 'OBJECTION' and l.kind = 'OBJECTION_REFUND') or (r.kind = 'DUPLICATE' and l.kind = 'DUPLICATE_REFUND' and l.gateway_txn_id = r.captured_txn_id)))`);

  return [
    { id: 'payments.one-charge-per-order', name: 'No order has more than one CHARGE; every PAID order has one', ok: multiCharge + paidWithoutCharge === 0, detail: `${multiCharge} multi-charged, ${paidWithoutCharge} PAID/CHARGE mismatches` },
    { id: 'payments.exam-fee-net-once', name: `No candidate charged more than ${EXAM_FEE_PAISE} paise net for the exam`, ok: overCharged === 0, detail: `${overCharged} over-charged (${refundsOutstanding} duplicate refunds still pending)` },
    { id: 'payments.paid-announced-once', name: 'Every PAID order has exactly one FeePaid / ObjectionFeePaid', ok: paidNotAnnouncedOnce === 0, detail: `${paidNotAnnouncedOnce} mismatched` },
    { id: 'payments.objection-refunded-once', name: 'No objection refunded twice', ok: refundedTwice === 0, detail: `${refundedTwice} refunded twice` },
    { id: 'payments.refund-announced', name: 'Every DONE objection refund has a RefundIssued event and every DONE refund a ledger row', ok: doneNotAnnounced + doneNotInLedger === 0, detail: `${doneNotAnnounced} unannounced, ${doneNotInLedger} not in ledger` },
  ];
}
