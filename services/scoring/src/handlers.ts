import { eq, sql } from 'drizzle-orm';
import type { ApplicationConfirmed, AttendanceRecorded, ObjectionFeePaid, RefundIssued, SheetCaptured, SheetFlagged } from '@ph/contracts';
import type { HandlerSpec } from '@ph/platform';
import { attendance, candidates, objections } from './schema';
import { applySheetCaptured, applySheetFlagged, markObjectionPaid } from './core';
import { raiseDisarmAlerts, recheckArmed } from './publication';

export const handlers = {
  /** Candidate projection: what merit (dob tie-break) and selection (preferences) need. */
  ApplicationConfirmed: async (e, tx) => {
    const p = e.payload as ApplicationConfirmed;
    const row = { candidateId: p.candidateId, name: p.name, dob: p.dob, deptPrefs: p.deptPrefs, confirmedAt: e.occurredAt };
    await tx.insert(candidates).values(row).onConflictDoUpdate({ target: candidates.candidateId, set: { name: row.name, dob: row.dob, deptPrefs: row.deptPrefs } });
  },

  /** A sheet was read: store it, score it now if its shift has a key, and re-check any armed revision. */
  SheetCaptured: async (e, tx) => {
    const p = e.payload as SheetCaptured;
    const outcome = await applySheetCaptured(tx, p, e.aggregateVersion);
    if (outcome !== 'stale') await raiseDisarmAlerts(await recheckArmed(tx, `sheet ${p.sheetId} captured`));
  },

  /** Review flags block normalisation; exclusion flags take the sheet out of scoring. */
  SheetFlagged: async (e, tx) => {
    const p = e.payload as SheetFlagged;
    const outcome = await applySheetFlagged(tx, p, e.aggregateVersion);
    if (outcome !== 'stale' && outcome !== 'ignored') await raiseDisarmAlerts(await recheckArmed(tx, `sheet ${p.sheetId} flagged ${p.reason}`));
  },

  ObjectionFeePaid: async (e, tx) => {
    const p = e.payload as ObjectionFeePaid;
    await markObjectionPaid(tx, p);
  },

  RefundIssued: async (e, tx) => {
    const p = e.payload as RefundIssued;
    const updated = await tx.update(objections).set({ refunded: true }).where(eq(objections.id, p.objectionId)).returning({ id: objections.id });
    if (updated.length === 0) throw new Error(`RefundIssued for unknown objection ${p.objectionId}`);
  },

  /** Attendance per candidate; the centre's highest sequence number wins regardless of arrival order (C15). */
  AttendanceRecorded: async (e, tx) => {
    const p = e.payload as AttendanceRecorded;
    const byCandidate = new Map(p.records.map((r) => [r.candidateId, r.present]));
    const rows = [...byCandidate].map(([candidateId, present]) => ({ candidateId, centreId: p.centreId, shiftId: p.shiftId, centreSeq: p.centreSeq, present }));
    for (let i = 0; i < rows.length; i += 1000) {
      await tx
        .insert(attendance)
        .values(rows.slice(i, i + 1000))
        .onConflictDoUpdate({
          target: attendance.candidateId,
          set: { centreId: sql`excluded.centre_id`, shiftId: sql`excluded.shift_id`, centreSeq: sql`excluded.centre_seq`, present: sql`excluded.present` },
          setWhere: sql`${attendance.centreSeq} < excluded.centre_seq`,
        });
    }
  },
} satisfies Record<string, HandlerSpec>;
