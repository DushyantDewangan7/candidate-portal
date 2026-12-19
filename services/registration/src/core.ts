import { and, eq } from 'drizzle-orm';
import { appendEvent, clock, type Db } from '@ph/platform';
import { applications } from './schema';

type Application = typeof applications.$inferSelect;

/**
 * Confirms an application exactly once. The conditional update is the guard: only the call that
 * flips SUBMITTED → CONFIRMED writes the ApplicationConfirmed event, however many FeePaid events
 * or retries arrive.
 */
export async function confirmApplication(tx: Db, candidateId: string, feeMode: 'PAID' | 'WAIVED'): Promise<boolean> {
  const updated: Application[] = await tx
    .update(applications)
    .set({ status: 'CONFIRMED', feeMode, confirmedAt: clock.nowIso() })
    .where(and(eq(applications.candidateId, candidateId), eq(applications.status, 'SUBMITTED')))
    .returning();
  const app = updated[0];
  if (!app) return false;
  await appendEvent(tx, {
    type: 'ApplicationConfirmed',
    aggregateId: `candidate:${candidateId}`,
    payload: {
      candidateId,
      name: app.name,
      dob: app.dob,
      phone: app.phone,
      hasWhatsapp: app.hasWhatsapp,
      submittedAt: new Date(app.submittedAt).toISOString(),
      districtPrefs: app.districtPrefs,
      deptPrefs: app.deptPrefs,
      needsGroundFloor: app.needsGroundFloor,
      needsScribe: app.needsScribe,
      photoKey: app.photoKey,
      photoVersion: app.photoVersion,
      feeMode,
    },
  });
  return true;
}
