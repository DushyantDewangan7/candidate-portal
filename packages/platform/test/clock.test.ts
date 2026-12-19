import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import './helpers';
import { clock } from '../src/clock';
import { closeRedis } from '../src/redis';
import { adaptPayload } from '../src/consumer';

beforeAll(async () => {
  await clock.reset();
  await clock.sync();
});
afterAll(async () => {
  await clock.reset();
  await closeRedis();
});

describe('clock', () => {
  it('advance moves now() for every reader', async () => {
    const before = Date.now();
    await clock.advance(3_600_000);
    await clock.sync();
    expect(clock.now().getTime()).toBeGreaterThanOrEqual(before + 3_599_000);
  });

  it('freeze stops time and set jumps to an exact minute', async () => {
    await clock.freeze();
    await clock.set('2027-01-05T04:30:00.000Z');
    await clock.sync();
    expect(clock.nowIso()).toBe('2027-01-05T04:30:00.000Z');
    await new Promise((r) => setTimeout(r, 30));
    expect(clock.nowIso()).toBe('2027-01-05T04:30:00.000Z');
  });
});

describe('event versions', () => {
  const v1 = {
    candidateId: 'C1', cardId: 'K1', version: 1, pdfKey: 'k', centreId: 'MYS-022', centreName: 'X',
    shiftId: 'S2', seatNo: 17, room: 'G-04', maskedName: 'K•••', issuedAt: '2026-11-14T10:00:00Z',
  };
  it('upcasts an old v1 event for a v2 consumer', () => {
    expect(adaptPayload('AdmitCardIssued', 1, 2, v1)).toMatchObject({ reportingTime: '2026-12-12 13:00' });
  });
  it('lets a v1 consumer read a v2 event by dropping new fields', () => {
    const out = adaptPayload('AdmitCardIssued', 2, 1, { ...v1, reportingTime: '2026-12-12 13:00' }) as any;
    expect(out.reportingTime).toBeUndefined();
    expect(out.cardId).toBe('K1');
  });
});
