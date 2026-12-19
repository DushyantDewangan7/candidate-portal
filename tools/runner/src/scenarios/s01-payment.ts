import { Api } from '../client';
import { requireSimGateway } from '../context';
import type { Scenario } from './index';

const PHOTO = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>').toString('base64');

/**
 * S1. An applicant pays. The gateway times out, then sends the success callback twice, one of
 * them an hour late. The applicant also presses "pay" again while the first attempt is pending.
 * Expect: one charge at the gateway (net), order PAID, application confirmed once.
 */
export const s01: Scenario = {
  id: 1,
  title: 'Fee: gateway times out, success callback arrives twice (one an hour late)',
  async run(ctx) {
    await requireSimGateway(ctx);
    const username = `s1-${ctx.seed}-${Date.now().toString(36)}`;
    const reg = await new Api().post<{ token: string; candidateId: string }>('registration', '/auth/register', { username, password: 'demo123' });
    const me = new Api(reg.token);
    ctx.log(`new applicant ${reg.candidateId}`);
    await me.post('registration', '/applications', {
      name: 'Scenario One', dob: '1999-01-01', phone: '9800000001', hasWhatsapp: true,
      districtPrefs: ['DT01', 'DT02', 'DT03'], deptPrefs: ['DEP01'], needsGroundFloor: false, needsScribe: false,
      waiverEligible: false, photoBase64: PHOTO, photoContentType: 'image/svg+xml',
    });

    await ctx.setFaults('payment-gateway', { timeoutFirst: true, duplicateCallback: true, holdLateCallback: true });
    const order = await me.post<any>('payments', '/orders', { purpose: 'EXAM_FEE' });
    const orderId = order.id ?? order.orderId;
    const first = await me.post<any>('payments', `/orders/${orderId}/pay`, {});
    ctx.log('first pay attempt answered', { status: first.status });
    ctx.log(`trace of this payment: ${me.lastTraceId} (paste it into Ops → Trace to follow it across services)`);
    // The applicant sees "processing" and presses pay again.
    const again = await me.post<any>('payments', `/orders/${orderId}/pay`, {}).catch((e) => ({ error: e.message }));
    ctx.log('second press answered', again);
    const reorder = await me.post<any>('payments', '/orders', { purpose: 'EXAM_FEE' });
    ctx.check((reorder.id ?? reorder.orderId) === orderId, 'a retry reuses the same order (no second order)');

    await ctx.waitFor('order to be PAID', async () => {
      const mine = await me.get<any>('payments', '/orders/me');
      const list: any[] = Array.isArray(mine) ? mine : (mine.orders ?? []);
      return list.find((o) => (o.id ?? o.orderId) === orderId && o.status === 'PAID');
    }, { timeoutMs: 120_000, intervalMs: 2000 });
    ctx.check(true, 'order PAID after the status query confirmed it');

    await ctx.advanceClock(60 * 60 * 1000);
    await ctx.ops.post('sim:payment-gateway', '/_release', {});
    ctx.log('released the duplicate callback, an hour later by the system clock');
    await new Promise((r) => setTimeout(r, 4000));

    const ledger = await ctx.ops.get<any>('sim:payment-gateway', `/_ledger?orderId=${orderId}`);
    const entry = ledger.orders[orderId];
    ctx.log('gateway ledger for the order', { charges: entry.charges.length, refunds: entry.refunds.length, netPaise: entry.netPaise });
    ctx.check(entry.netPaise === 50_000, `the gateway shows the applicant charged once net: ₹${entry.netPaise / 100} (${entry.charges.length} capture(s), ${entry.refunds.length} refund(s))`);

    const app = await ctx.waitFor('application CONFIRMED', async () => {
      const a = await me.get<any>('registration', '/applications/me');
      return a.status === 'CONFIRMED' ? a : false;
    });
    ctx.check(app.feeMode === 'PAID', 'application confirmed once as PAID');
  },
  async cleanup(ctx) {
    await ctx.clearFaults('payment-gateway');
  },
};
