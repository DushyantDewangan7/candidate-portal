import { eq } from 'drizzle-orm';
import type { FeePaid } from '@ph/contracts';
import type { HandlerSpec } from '@ph/platform';
import { applications } from './schema';
import { confirmApplication } from './core';

export const handlers = {
  /** Fee received: confirm the application. A duplicate FeePaid finds it already CONFIRMED. */
  FeePaid: async (e, tx) => {
    const p = e.payload as FeePaid;
    const found = await tx.select({ id: applications.candidateId }).from(applications).where(eq(applications.candidateId, p.candidateId));
    // A fee for an application we have not stored yet: fail so the queue retries with back-off.
    if (found.length === 0) throw new Error(`FeePaid for unknown application ${p.candidateId}`);
    await confirmApplication(tx, p.candidateId, 'PAID');
  },
} satisfies Record<string, HandlerSpec>;
