import type { AdmitCardIssuedV2T, ApplicationConfirmed, ResultRevisionDisarmed, ResultRevisionStaged, SelectionChanged } from '@ph/contracts';
import type { HandlerSpec } from '@ph/platform';
import { disarmRevision, recordCardIssued, recordSelectionChange, stageRevision, upsertContact } from './core';

export const handlers = {
  /** A confirmed applicant becomes a contact (phone, WhatsApp or not). */
  ApplicationConfirmed: async (e, tx) => {
    await upsertContact(tx, e.payload as ApplicationConfirmed);
  },

  /** Every contact gets a RESULT intent released at visibleFrom; nothing leaves before the minute. */
  ResultRevisionStaged: async (e, tx) => {
    await stageRevision(tx, e.payload as ResultRevisionStaged, e.traceId);
  },

  /** The revision will not go live: cancel what has not been released. */
  ResultRevisionDisarmed: async (e, tx) => {
    await disarmRevision(tx, e.payload as ResultRevisionDisarmed);
  },

  /**
   * Read as v2 (scenario 17's new consumer): v1 events are upcast with a reportingTime derived
   * from the shift, so the reissue message can say when to report.
   */
  AdmitCardIssued: {
    version: 2,
    handle: async (e, tx) => {
      await recordCardIssued(tx, e.payload as AdmitCardIssuedV2T, e.traceId);
    },
  },

  /** Department webhook delivery (next seq) plus a SELECTION message per affected candidate. */
  SelectionChanged: async (e, tx) => {
    await recordSelectionChange(tx, e.payload as SelectionChanged, e.traceId);
  },
} satisfies Record<string, HandlerSpec>;
