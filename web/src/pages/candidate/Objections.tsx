import { useState, type FormEvent } from 'react';
import { api, apiResponse } from '../../api';
import { useAction, type Loaded } from '../../hooks';
import { arr, pick, rupees } from '../../fmt';
import { OBJECTION_FEE, QUESTIONS } from '../../reference';
import { Field, PageHead, Panel, Problem, Section, Stamp, StatusStamp } from '../../ui';
import { goToCheckout, orderId, orderStatus, useObjections, useOrders, useReturnFromCheckout } from './shared';

export function CandidateObjections() {
  const { orders, list, pending } = useOrders();
  const objections = useObjections(pending);
  useReturnFromCheckout(() => {
    orders.reload();
    objections.reload();
  });
  return (
    <main id="main" className="page">
      <PageHead title="Objections" meta={`Challenge a question on the provisional answer key. The fee is ${rupees(null, OBJECTION_FEE)} per question, refunded if the experts uphold it.`} />
      <ObjectionsSection objections={objections} orders={list} reloadOrders={orders.reload} />
    </main>
  );
}

/* AWAITING_PAYMENT → PAID → UPHELD (refunded) | REJECTED */
function ObjectionsSection({ objections, orders, reloadOrders }: { objections: Loaded<any>; orders: any[]; reloadOrders: () => void }) {
  const [q, setQ] = useState('');
  const [claim, setClaim] = useState('');
  const list: any[] = arr(objections.data, 'objections');

  const payFor = async (objectionId: string) => {
    const o = await api('payments', '/orders', { body: { purpose: 'OBJECTION', ref: objectionId } });
    const r = await apiResponse('payments', `/orders/${encodeURIComponent(orderId(o))}/pay`, { method: 'POST', body: {} });
    if (goToCheckout(r)) return r.status;
    reloadOrders();
    objections.reload();
    return r.status;
  };
  const pay = useAction(payFor);
  const file = useAction(async (questionNo: number, text: string) => {
    const created = await api('scoring', '/objections', { body: { questionNo, claim: text } });
    objections.reload();
    const id = pick(created, 'objection.id', 'id');
    if (id != null) await payFor(String(id));
    return created;
  });

  const orderFor = (o: any) => orders.find((x) => pick(x, 'purpose') === 'OBJECTION' && String(pick(x, 'ref')) === String(pick(o, 'id')));

  const onFile = async (e: FormEvent) => {
    e.preventDefault();
    const n = Number(q);
    if (!Number.isInteger(n) || n < 1 || n > QUESTIONS || claim.trim().length < 3) return;
    if (await file.run(n, claim.trim())) {
      setQ('');
      setClaim('');
    }
  };

  const refunded = list.filter((o) => o.refunded === true).length * OBJECTION_FEE;
  const charged = list.filter((o) => String(o.status) !== 'AWAITING_PAYMENT').length * OBJECTION_FEE;

  return (
    <Section title="Answer key objections" id="objections" icon="flag">
      <Panel state={objections} what="Your objections">
        {() =>
          list.length === 0 ? (
            <p className="muted small">You have not filed any objection.</p>
          ) : (
            <div className="tbl-wrap">
              <table className="t" style={{ minWidth: 560 }}>
                <thead>
                  <tr>
                    <th scope="col">Q</th>
                    <th scope="col">Your claim</th>
                    <th scope="col" className="num">Fee</th>
                    <th scope="col">Verdict</th>
                    <th scope="col">Refund</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((o: any, i: number) => {
                    const st = String(pick(o, 'status') ?? '');
                    const ord = orderFor(o);
                    const pending = st === 'AWAITING_PAYMENT' && ord && orderStatus(ord) === 'PENDING';
                    return (
                      <tr key={String(pick(o, 'id') ?? i)}>
                        <th scope="row" className="mono">{pick(o, 'questionNo')}</th>
                        <td>{pick(o, 'claim')}</td>
                        <td className="num">{rupees(null, OBJECTION_FEE)}</td>
                        <td>
                          {st === 'AWAITING_PAYMENT' ? (
                            <Stamp tone="warn" small>{pending ? 'Payment processing' : 'Fee not paid'}</Stamp>
                          ) : st === 'PAID' ? (
                            <Stamp tone="info" small>With the experts</Stamp>
                          ) : st === 'UPHELD' ? (
                            <Stamp tone="ok" small>Upheld</Stamp>
                          ) : st === 'REJECTED' ? (
                            <Stamp tone="neutral" small>Not upheld</Stamp>
                          ) : (
                            <StatusStamp status={st} />
                          )}
                        </td>
                        <td>
                          {st === 'AWAITING_PAYMENT' && !pending ? (
                            <button type="button" className="btn sm" disabled={pay.busy} onClick={() => pay.run(String(pick(o, 'id')))}>
                              Pay {rupees(null, OBJECTION_FEE)}
                            </button>
                          ) : o.refunded ? (
                            <>
                              <span className="mono">{rupees(null, OBJECTION_FEE)}</span> refunded
                            </>
                          ) : st === 'UPHELD' ? (
                            <span className="muted">Refund on its way</span>
                          ) : st === 'REJECTED' ? (
                            <span className="muted">No refund</span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Total</td>
                    <td />
                    <td className="num">{rupees(null, charged)}</td>
                    <td />
                    <td>
                      <span className="mono">{rupees(null, refunded)}</span> refunded
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )
        }
      </Panel>
      <Problem error={pay.error} what="The objection payment" />

      <form className="form box" onSubmit={onFile} aria-labelledby="obj-new">
        <h3 id="obj-new">File an objection</h3>
        <div className="form-grid">
          <Field label="Question number" htmlFor="obj-q" hint={`1 to ${QUESTIONS}`}>
            <input id="obj-q" type="number" className="mono" min={1} max={QUESTIONS} step={1} value={q} onChange={(e) => setQ(e.target.value)} required />
          </Field>
          <Field label="What is wrong with the key" htmlFor="obj-claim">
            <textarea id="obj-claim" rows={2} maxLength={1000} value={claim} onChange={(e) => setClaim(e.target.value)} placeholder="Answer should be C, not B" required />
          </Field>
        </div>
        <p className="hint">Open while the provisional key is out. The fee is {rupees(null, OBJECTION_FEE)} per question, refunded if the experts uphold it.</p>
        <Problem error={file.error} what="The objection" />
        <div className="actions">
          <button type="submit" className="btn primary" disabled={file.busy || !q || claim.trim().length < 3}>
            {file.busy ? 'Filing…' : `File objection and pay ${rupees(null, OBJECTION_FEE)}`}
          </button>
          {file.result && !file.error && <span className="ok-text small">Objection filed.</span>}
        </div>
      </form>
    </Section>
  );
}
