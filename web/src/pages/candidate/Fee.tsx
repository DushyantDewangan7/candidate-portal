import { api, apiResponse } from '../../api';
import { useAction, useLoad, type Loaded } from '../../hooks';
import { arr, clockTime, dateTime, pick, rupees } from '../../fmt';
import { EXAM_FEE } from '../../reference';
import { DL, OpenLink, PageHead, Panel, Problem, Section, StatusStamp } from '../../ui';
import { feeStamp, feeState, goToCheckout, isPaid, orderId, useApplication, useOrders, useReturnFromCheckout } from './shared';

export function CandidateFee() {
  const app = useApplication();
  const { orders, feeOrders } = useOrders();
  useReturnFromCheckout(orders.reload);
  const noApplication = app.error?.status === 404;
  return (
    <main id="main" className="page">
      <PageHead title="Exam fee" meta={`The exam fee is ${rupees(null, EXAM_FEE)}, paid once. If the bank is slow to answer, this page checks by itself and you are never charged twice.`} />
      {noApplication ? (
        <div className="card">
          <p>Send your application first. The fee can be paid as soon as it is in.</p>
          <div className="actions">
            <OpenLink to="/candidate/application">Open the application form</OpenLink>
          </div>
        </div>
      ) : app.data === undefined && !app.error ? (
        <p className="loading">Loading…</p>
      ) : (
        <FeeSection app={app.data} orders={orders} feeOrders={feeOrders} />
      )}
    </main>
  );
}

function attemptText(t: any): Array<[string, string, boolean]> {
  const st = String(pick(t, 'status') ?? '').toUpperCase();
  const lines: Array<[string, string, boolean]> = [[String(pick(t, 'createdAt') ?? ''), 'Payment started', false]];
  if (st === 'SUCCESS') lines.push([String(pick(t, 'resolvedAt') ?? ''), 'Gateway confirmed payment', true]);
  else if (st === 'FAILED') lines.push([String(pick(t, 'resolvedAt') ?? ''), 'Declined by the bank. Nothing charged', false]);
  else if (pick(t, 'checkoutUrl')) lines.push(['', 'Waiting for you to pay on the payment page. Nothing is charged twice', false]);
  else lines.push(['', 'Waiting for the gateway to confirm. Nothing is charged twice', false]);
  return lines;
}

function FeeSection({ app, orders, feeOrders }: { app: any; orders: Loaded<any>; feeOrders: any[] }) {
  const { paid, latest, st, waived } = feeState(app, feeOrders);
  // Attempts come with the single-order view only.
  const detail = useLoad(() => (latest ? api('payments', `/orders/${encodeURIComponent(orderId(latest))}`) : Promise.resolve(null)), [latest ? orderId(latest) : '', st]);
  const pay = useAction(async () => {
    // POST /orders returns the one exam-fee order, creating it the first time.
    const o = latest && !isPaid(latest) ? latest : await api('payments', '/orders', { body: { purpose: 'EXAM_FEE' } });
    const r = await apiResponse('payments', `/orders/${encodeURIComponent(orderId(o))}/pay`, { method: 'POST', body: {} });
    if (goToCheckout(r)) return { status: r.status, data: r.data };
    orders.reload();
    return { status: r.status, data: r.data };
  });
  const processing = !paid && (pay.result?.status === 202 || st === 'PENDING');
  const attempts: any[] = arr(detail.data, 'attempts');
  // Hosted checkout: the open attempt's page, to finish paying (never a second charge).
  const openCheckout = attempts.find((a) => String(pick(a, 'status')).toUpperCase() === 'PENDING' && pick(a, 'checkoutUrl'));

  return (
    <Section title="Payment" id="fee" icon="rupee" tools={feeStamp({ waived, paid, processing, st })}>
      {waived ? (
        <p>You said you are eligible for a fee waiver, so there is nothing to pay. Your application is confirmed without a fee.</p>
      ) : (
        <Panel state={orders} what="Your payments">
          {() => (
            <div className="stack">
              {processing && (
                <p className="note warn">
                  {openCheckout
                    ? 'Finish paying on the payment page. When you come back, this page checks with the gateway by itself.'
                    : pick(pay.result?.data, 'message') ?? 'Waiting for the bank to confirm.'}{' '}
                  You will never be charged twice.
                </p>
              )}
              {processing && openCheckout && (
                <div className="actions">
                  <a className="btn primary" href={String(pick(openCheckout, 'checkoutUrl'))}>
                    Continue to the payment page
                  </a>
                </div>
              )}
              {attempts.length > 0 ? (
                <ol className="ruled log">
                  {attempts.flatMap(attemptText).map(([at, text, strong], i) => (
                    <li key={i}>
                      <span className="at">{at ? clockTime(at) : '…'}</span>
                      <span>{strong ? <strong>{text}</strong> : text}</span>
                    </li>
                  ))}
                  {paid && pick(paid, 'paidAt') && (
                    <li>
                      <span className="at">{clockTime(pick(paid, 'paidAt'))}</span>
                      <span>
                        <strong>Fee recorded: {rupees(paid, EXAM_FEE)} charged once</strong>
                      </span>
                    </li>
                  )}
                </ol>
              ) : latest ? (
                <DL rows={[['Order', <span className="mono">{orderId(latest)}</span>], ['Status', <StatusStamp status={st} />], ['Amount', <span className="mono">{rupees(latest, EXAM_FEE)}</span>]]} />
              ) : (
                <p>
                  The exam fee is <span className="mono">{rupees(null, EXAM_FEE)}</span>. Your application is confirmed once it is paid.
                </p>
              )}
              {latest && (
                <p className="small muted">
                  Order <span className="chip">{orderId(latest)}</span>
                  {paid && pick(paid, 'paidAt') ? <> paid {dateTime(pick(paid, 'paidAt'))}</> : null}
                </p>
              )}
              <Problem error={pay.error} what="The payment" />
              {!paid && (
                <div className="actions">
                  <button type="button" className="btn primary" disabled={pay.busy || processing} onClick={() => pay.run()}>
                    {pay.busy ? 'Contacting the gateway…' : st === 'FAILED' ? `Try again: pay ${rupees(null, EXAM_FEE)}` : `Pay ${rupees(null, EXAM_FEE)} exam fee`}
                  </button>
                </div>
              )}
            </div>
          )}
        </Panel>
      )}
    </Section>
  );
}
