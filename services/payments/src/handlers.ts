import type { ObjectionsDecided } from '@ph/contracts';
import type { HandlerSpec } from '@ph/platform';
import { scheduleObjectionRefunds } from './core';
import { enqueueRefund } from './queues';

export const handlers = {
  /**
   * Objection verdicts: one refund per upheld objection with a paid fee. A redelivered event is
   * stopped by the inbox; a re-sent decision for the same objection by UNIQUE(objection_id).
   */
  ObjectionsDecided: async (e, tx) => {
    const p = e.payload as ObjectionsDecided;
    const created = await scheduleObjectionRefunds(tx, p.decisions);
    // The refund rows are the intent. These jobs are a nudge, delayed so this transaction has
    // committed when they run; if one runs early it finds no row and the sweep picks it up.
    for (const id of created) await enqueueRefund(id, { delayMs: 1000 }).catch(() => {});
  },
} satisfies Record<string, HandlerSpec>;
