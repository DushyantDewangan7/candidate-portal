import type { ApplicationConfirmed } from '@ph/contracts';
import { clock, type HandlerSpec } from '@ph/platform';
import { candidates } from './schema';

export const handlers = {
  /**
   * A confirmed applicant becomes a candidate to seat. Registration confirms each application
   * once, so the first copy wins and a redelivery (already caught by the inbox) changes nothing.
   * The seat itself comes from the next allocation run.
   */
  ApplicationConfirmed: async (e, tx) => {
    const p = e.payload as ApplicationConfirmed;
    await tx
      .insert(candidates)
      .values({
        candidateId: p.candidateId,
        submittedAt: p.submittedAt,
        districtPrefs: p.districtPrefs,
        needsGroundFloor: p.needsGroundFloor || p.needsScribe,
        needsScribe: p.needsScribe,
        receivedAt: clock.nowIso(),
      })
      .onConflictDoNothing();
  },
} satisfies Record<string, HandlerSpec>;
