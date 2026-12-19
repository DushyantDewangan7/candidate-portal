import type { EventType } from './events';

/** Exam shifts: three shifts over two days. Reporting is one hour before the start. */
export const shifts: Record<string, { date: string; start: string; end: string }> = {
  S1: { date: '2026-12-12', start: '09:00', end: '11:30' },
  S2: { date: '2026-12-12', start: '14:00', end: '16:30' },
  S3: { date: '2026-12-13', start: '09:00', end: '11:30' },
};

export function reportingTimeFor(shiftId: string): string {
  const s = shifts[shiftId];
  if (!s) return '';
  const [h, m] = s.start.split(':').map(Number);
  return `${s.date} ${String(h - 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

type Upcaster = (payload: any) => any;

/**
 * upcasters[type][n] turns a version-n payload into version n+1. Consumers that ask for a newer
 * version than the event carries are walked up this chain; consumers that ask for an older one
 * read the newer payload with the older schema (unknown fields are dropped).
 */
export const upcasters: Partial<Record<EventType, Record<number, Upcaster>>> = {
  AdmitCardIssued: {
    1: (p) => ({ ...p, reportingTime: reportingTimeFor(p.shiftId) }),
  },
};
