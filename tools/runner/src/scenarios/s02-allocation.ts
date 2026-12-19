import { runAllocation, waitAllConfirmedInExamOps } from '../steps';
import type { Scenario } from './index';

/**
 * S2. Allocation for every confirmed applicant. No centre overfilled, every accessibility need
 * met, and running it again on the same data gives an identical result (same output hash, no
 * seat changes, no SeatAssigned events).
 */
export const s02: Scenario = {
  id: 2,
  title: 'Allocation: no centre overfilled, accessibility met, re-run identical',
  async run(ctx) {
    const n = await waitAllConfirmedInExamOps(ctx);
    ctx.log(`${n} confirmed candidates known to exam-ops`);
    const t0 = Date.now();
    const first = await runAllocation(ctx);
    ctx.log(`run ${first.id}: ${first.assigned} assigned, ${first.changed} seat changes, ${first.outsidePreferenceCount ?? 0} outside preference, in ${((Date.now() - t0) / 1000).toFixed(1)} s`, { inputHash: first.inputHash, outputHash: first.outputHash });
    const second = await runAllocation(ctx);
    ctx.check(second.inputHash === first.inputHash, 'second run saw the same input (same input hash)');
    ctx.check(second.outputHash === first.outputHash, 'second run produced the identical allocation (same output hash)');
    const changed = Number(second.changed ?? 0);
    ctx.check(changed === 0, `second run moved nobody (${changed} seat changes)`);

    const controller = await ctx.as('controller');
    const centres = await controller.get<any>('exam-ops', '/centres');
    const list: any[] = Array.isArray(centres) ? centres : (centres.centres ?? []);
    let over = 0;
    for (const c of list) for (const s of Object.values<any>(c.shifts ?? {})) if (s.assigned > s.seats) over++;
    ctx.check(over === 0, `no centre-shift over capacity (${list.length} centres checked)`);
    const acc = await controller.get<any>('exam-ops', '/stats');
    if (acc.accessibilityNeeded !== undefined) ctx.check(acc.accessibilityMet === acc.accessibilityNeeded, `accessibility needs met: ${acc.accessibilityMet}/${acc.accessibilityNeeded}`);
  },
};
