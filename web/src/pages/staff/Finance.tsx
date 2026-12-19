import { useState } from 'react';
import { api } from '../../api';
import { usePoll } from '../../hooks';
import { arr, dateTime, humanize, num, pick, rupees } from '../../fmt';
import { Kpis, PageHead, Panel, Section, StatusStamp, Table, Updated } from '../../ui';

/** payments order statuses: CREATED → PENDING (attempt out) → PAID, or FAILED (can be paid again). */
const statuses = ['', 'CREATED', 'PENDING', 'PAID', 'FAILED'];
const paise = (n: unknown) => rupees({ amountPaise: Number(n ?? 0) });

export function FinanceLedger() {
  const ledger = usePoll(() => api('payments', '/ledger/summary'), 30000);
  const L: any = ledger.data;
  const byKind = Object.entries((L?.byKind ?? {}) as Record<string, any>).map(([kind, v]) => ({ kind, ...v }));

  return (
    <main id="main" className="page">
      <PageHead title="Ledger" meta="Every rupee in and out, from the ledger. Payments the gateway has not settled are checked every minute." />

      <Section id="ledger" icon="book" title="Ledger summary" tools={<Updated at={ledger.at} />}>
        <Panel state={ledger} what="The ledger summary">
          {() => (
            <div className="stack">
              <Kpis
                items={[
                  { label: 'Collected', value: paise(L.collectedPaise), icon: 'rupee' },
                  { label: 'Refunded', value: paise(L.refundedPaise), icon: 'refresh' },
                  { label: 'Net', value: paise(L.netPaise), icon: 'book' },
                  { label: 'Attempts pending over 2 min', value: num(pick(L, 'exceptions.attemptsPendingOver2Min')), tone: Number(pick(L, 'exceptions.attemptsPendingOver2Min')) > 0 ? 'warn' : 'ok', icon: 'clock' },
                  { label: 'Callbacks not yet confirmed', value: num(pick(L, 'exceptions.unverifiedCallbacks')), tone: Number(pick(L, 'exceptions.unverifiedCallbacks')) > 0 ? 'warn' : 'ok', icon: 'alert' },
                ]}
              />
              <div className="grid">
                <div className="stack tight">
                  <Table
                    rows={byKind}
                    caption="Ledger entries by kind"
                    rowKey={(r: any) => r.kind}
                    columns={[
                      { key: 'kind', label: 'Ledger entry', render: (r: any) => humanize(r.kind) },
                      { key: 'count', label: 'Entries', num: true, render: (r: any) => num(r.count) },
                      { key: 'amountPaise', label: 'Amount', num: true, render: (r: any) => paise(r.amountPaise) },
                    ]}
                  />
                  <p className="hint">A duplicate capture is money the gateway took twice; it is refunded automatically and shows as a duplicate refund.</p>
                </div>
                <div>
                  <Table
                    rows={arr(L, 'orders')}
                    caption="Orders by purpose and status"
                    rowKey={(r: any) => `${r.purpose}|${r.status}`}
                    columns={[
                      { key: 'purpose', label: 'Orders', render: (r: any) => humanize(r.purpose) },
                      { key: 'status', label: 'Status', render: (r: any) => <StatusStamp status={r.status} /> },
                      { key: 'count', label: 'Count', num: true, render: (r: any) => num(r.count) },
                    ]}
                  />
                </div>
                <div>
                  <Table
                    rows={arr(L, 'refunds')}
                    caption="Refunds"
                    empty="No refunds."
                    rowKey={(r: any) => `${r.kind}|${r.status}`}
                    columns={[
                      { key: 'kind', label: 'Refunds', render: (r: any) => humanize(r.kind) },
                      { key: 'status', label: 'Status', render: (r: any) => <StatusStamp status={r.status} /> },
                      { key: 'count', label: 'Count', num: true, render: (r: any) => num(r.count) },
                    ]}
                  />
                </div>
              </div>
            </div>
          )}
        </Panel>
      </Section>
    </main>
  );
}

export function FinanceOrders() {
  const [status, setStatus] = useState('');
  const [purpose, setPurpose] = useState('');
  const orders = usePoll(() => api('payments', '/orders', { query: { status, purpose, limit: 200 } }), 15000, [status, purpose]);

  return (
    <main id="main" className="page">
      <PageHead title="Orders" meta="Every payment order, exam fees and objection fees. Filter by status to find stuck or failed payments." />

      <Section id="orders" icon="list" title="Payment orders" tools={<><span className="small muted">{orders.data ? `${num(pick(orders.data, 'total'))} matching` : ''}</span><Updated at={orders.at} /></>}>
        <div className="actions tight">
          <div className="btn-group" role="group" aria-label="Filter by status">
            {statuses.map((s) => (
              <button key={s || 'all'} type="button" className="btn sm" aria-pressed={status === s} onClick={() => setStatus(s)}>
                {s ? humanize(s) : 'All statuses'}
              </button>
            ))}
          </div>
          <label className="visually-hidden" htmlFor="purpose">Purpose</label>
          <select id="purpose" value={purpose} onChange={(e) => setPurpose(e.target.value)} style={{ width: 'auto', height: 34, fontSize: 14 }}>
            <option value="">Any purpose</option>
            <option value="EXAM_FEE">Exam fee</option>
            <option value="OBJECTION">Objection</option>
          </select>
        </div>
        <Panel state={orders} what="Orders">
          {(d) => (
            <Table
              rows={arr(d, 'orders')}
              minWidth={760}
              empty={status ? `No ${humanize(status).toLowerCase()} orders.` : 'No orders yet.'}
              rowKey={(o: any) => String(o.id)}
              columns={[
                { key: 'id', label: 'Order', mono: true },
                { key: 'candidateId', label: 'Candidate', mono: true },
                { key: 'purpose', label: 'Purpose', render: (o: any) => <>{humanize(o.purpose)}{o.ref ? <span className="mono small muted"> · {String(o.ref).slice(0, 8)}</span> : null}</> },
                { key: 'amount', label: 'Amount', num: true, render: (o: any) => rupees(o) },
                { key: 'status', label: 'Status', render: (o: any) => <StatusStamp status={o.status} /> },
                { key: 'createdAt', label: 'Created', mono: true, render: (o: any) => dateTime(o.createdAt) },
                { key: 'paidAt', label: 'Paid', mono: true, render: (o: any) => (o.paidAt ? dateTime(o.paidAt) : '—') },
              ]}
            />
          )}
        </Panel>
      </Section>
    </main>
  );
}
