import type { AttendanceRecorded } from '@ph/contracts';
import type { HandlerSpec } from '@ph/platform';
import { applyAttendance } from './core';

export const handlers = {
  /**
   * A centre's attendance snapshot. Offline centres send late and out of order, so the centre's
   * own sequence decides (highest wins), not arrival order. Redelivery is skipped by the inbox;
   * an older sequence arriving later is ignored inside applyAttendance.
   */
  AttendanceRecorded: async (e, tx) => {
    await applyAttendance(tx, e.payload as AttendanceRecorded);
  },
} satisfies Record<string, HandlerSpec>;
