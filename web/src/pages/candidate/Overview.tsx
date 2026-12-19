import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useSession } from '../../api';
import type { Loaded } from '../../hooks';
import { arr, dateOnly, dateTime, dec, notPublishedText, num, pct, pick, rupees } from '../../fmt';
import { departmentName, districtName, EXAM_FEE, reportingTime, shiftText, shifts } from '../../reference';
import { Icon, Panel, Progress, Stamp, SummaryCard } from '../../ui';
import { cardKind, cardStamp, deliveryText, feeStamp, feeState, intentTitle, isPaid, useApplication, useCard, useMessages, useObjections, useOrders, useResult, useSeat } from './shared';

export function CandidateOverview() {
  const session = useSession();
  const app = useApplication();
  const { orders, feeOrders, pending } = useOrders();
  const seat = useSeat();
  const card = useCard();
  const objections = useObjections(pending);
  const result = useResult();
  const messages = useMessages();

  // A fee that just went through confirms the application: reload it once.
  const feePaid = feeOrders.some(isPaid);
  const reloadApp = app.reload;
  useEffect(() => {
    if (feePaid) reloadApp();
  }, [feePaid, reloadApp]);

  const a: any = app.data;
  const noApplication = app.error?.status === 404;

  const name = pick(a, 'name');
  return (
    <main id="main" className="page">
      <div className="page-head">
        <div className="stack tight">
          <h1>{name ? `Welcome, ${name}` : 'Welcome'}</h1>
          <div className="title-line">
            <span className="chip">
              <span className="visually-hidden">Application number </span>
              {pick(a, 'candidateId') ?? session?.candidateId ?? '—'}
            </span>
            {seat.data && (
              <span className="small muted">
                Roll no <span className="chip">{pick(seat.data, 'candidateId') ?? session?.candidateId}</span>
              </span>
            )}
          </div>
        </div>
        <p className="small muted" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon name="phone" size={16} />
          <span>
            Helpdesk <span className="tnum strong">1800-000-0000</span> (demo)
          </span>
        </p>
      </div>

      <Journey app={a} feeOrders={feeOrders} seat={seat} card={card.data} objections={arr(objections.data, 'objections')} result={result} />

      {noApplication ? (
        <section className="card" aria-labelledby="apply-h">
          <h2 id="apply-h">You have not applied yet</h2>
          <p>Fill in the application once: your details, district and department preferences, and a photo. The exam fee comes next.</p>
          <div className="actions">
            <Link to="/candidate/application" className="btn primary">
              Open the application form
            </Link>
          </div>
        </section>
      ) : (
        <div className="grid pair stretch">
          <FeeSummary app={a} orders={orders} feeOrders={feeOrders} />
          <CardSummary card={card} seat={seat} />
          <ResultSummary result={result} />
          <MessageSummary messages={messages} />
        </div>
      )}
    </main>
  );
}

/* ---------- journey ---------- */

function Journey({ app, feeOrders, seat, card, objections, result }: { app: any; feeOrders: any[]; seat: Loaded<any>; card: any; objections: any[]; result: Loaded<any> }) {
  const paidOrder = feeOrders.find(isPaid);
  const waived = app?.waiverEligible === true;
  const confirmed = String(app?.status ?? '').toUpperCase() === 'CONFIRMED';
  const s = seat.data;
  const ck = card ? cardKind(card) : 'none';
  const r = result.data;
  const shiftId = pick(s, 'shiftId');
  const steps = [
    { label: 'Applied', done: !!app, detail: app ? dateTime(pick(app, 'submittedAt')) : 'Fill in the application form', mono: !!app },
    { label: waived ? 'Fee waived' : 'Fee paid', done: !!paidOrder || confirmed, detail: waived ? 'No fee to pay' : paidOrder ? `${rupees(paidOrder, EXAM_FEE)}, charged once` : `${rupees(null, EXAM_FEE)} exam fee` },
    { label: 'Seat allocated', done: !!s, detail: s ? `${districtName(pick(s, 'district'))}${shiftId ? `, shift ${String(shiftId).replace(/^S/, '')}` : ''}` : 'After fees close' },
    { label: 'Admit card', done: ck === 'ready', detail: ck === 'ready' ? `Version ${pick(card, 'version') ?? 1}` : ck === 'queued' ? 'Being generated' : ck === 'replacing' ? 'Being replaced' : s ? 'Not made yet' : 'After seats' },
    { label: 'Exam taken', done: !!r, detail: r ? 'Sheet scanned' : shiftId && shifts[shiftId] ? dateOnly(`${shifts[shiftId].date}T12:00:00+05:30`) : 'On your shift' },
    { label: 'Objections', done: !!r, detail: objections.length ? `${objections.length} filed` : 'Optional' },
    { label: 'Result', done: !!r, detail: r ? `Revision ${pick(r, 'revisionNo') ?? ''} is live` : 'Not published yet' },
  ];
  const current = steps.findIndex((x) => !x.done);
  return (
    <section className="card" aria-labelledby="journey-h">
      <div className="sec-head">
        <h2 id="journey-h">Your exam, step by step</h2>
        {current >= 0 ? <Stamp tone="info">Next: {steps[current].label}</Stamp> : <Stamp tone="ok">Every step done</Stamp>}
      </div>
      <ol className="stepper" aria-label="Progress">
        {steps.map((st, i) => {
          const cls = st.done ? 'done' : i === current ? 'current' : 'todo';
          const lineIn = i > 0 && steps[i - 1].done && st.done;
          const lineOut = st.done && !!steps[i + 1]?.done;
          return (
            <li key={st.label} className={`${cls}${lineIn ? ' line-done' : ''}${lineOut ? ' out-done' : ''}`} aria-current={i === current ? 'step' : undefined}>
              <span className="step-dot" aria-hidden="true">
                {st.done ? <Icon name="check" size={16} strokeWidth={2.75} /> : i + 1}
              </span>
              <span className="step-label">
                {st.label}
                <span className="visually-hidden">{st.done ? ': done' : i === current ? ': next step' : ': not yet'}</span>
              </span>
              <span className="step-detail">{st.detail}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/* ---------- summary cards: one line each, the full page is one click away ---------- */

function FeeSummary({ app, orders, feeOrders }: { app: any; orders: Loaded<any>; feeOrders: any[] }) {
  const { paid, latest, st, waived } = feeState(app, feeOrders);
  const processing = !paid && st === 'PENDING';
  return (
    <SummaryCard icon="rupee" title="Exam fee" status={feeStamp({ waived, paid, processing, st })} to="/candidate/fee" linkLabel="Open exam fee">
      {waived ? (
        <p>No fee to pay. Your application is confirmed without one.</p>
      ) : (
        <Panel state={orders} what="Your payments">
          {() =>
            paid ? (
              <p>
                <span className="mono">{rupees(paid, EXAM_FEE)}</span> paid{pick(paid, 'paidAt') ? ` on ${dateTime(pick(paid, 'paidAt'))}` : ''}, charged once.
              </p>
            ) : processing ? (
              <p>Waiting for the bank to confirm. You will never be charged twice.</p>
            ) : st === 'FAILED' ? (
              <p>The last attempt was declined and nothing was charged. You can pay again.</p>
            ) : (
              <p>
                The exam fee is <span className="mono">{rupees(null, EXAM_FEE)}</span>. Your application is confirmed once it is paid.
              </p>
            )
          }
        </Panel>
      )}
      {latest && (
        <p className="small muted">
          Order <span className="chip">{String(pick(latest, 'id', 'orderId') ?? '')}</span>
        </p>
      )}
    </SummaryCard>
  );
}

function CardSummary({ card, seat }: { card: Loaded<any>; seat: Loaded<any> }) {
  const c = card.data;
  const kind = c ? cardKind(c) : 'none';
  const done = pick(c, 'run.done');
  const total = pick(c, 'run.total');
  const position = pick(c, 'position');
  const s = seat.data ?? {};
  const shiftId = pick(c, 'shiftId') ?? pick(s, 'shiftId');
  return (
    <SummaryCard icon="card" title="Admit card" status={cardStamp(c)} to="/candidate/admit-card" linkLabel="Open admit card">
      <Panel state={card} what="Your admit card">
        {() =>
          kind === 'ready' ? (
            <>
              <p className="strong">{pick(c, 'centre.centreName') ?? pick(s, 'centreName') ?? 'Centre on the card'}</p>
              <p className="small muted">
                {shiftText(shiftId)}. Report by <span className="tnum strong">{shiftId ? reportingTime(shiftId) : String(pick(c, 'reportingTime') ?? '—').slice(-5)}</span>
              </p>
            </>
          ) : kind === 'queued' || kind === 'replacing' ? (
            <>
              <p>
                {kind === 'replacing' ? 'A new version is being made. ' : ''}In the queue{position != null ? <>, about <strong className="mono">{num(Math.max(0, Number(position) - 1))}</strong> cards ahead of yours</> : ''}.
              </p>
              {total != null && <Progress value={pct(done, total)} label="Cards generated" />}
            </>
          ) : (
            <p>{pick(c, 'reason') === 'NO_SEAT' ? 'Cards are made after seats are allocated. You will get an SMS.' : 'Not made yet. It will appear here, and you will get an SMS.'}</p>
          )
        }
      </Panel>
    </SummaryCard>
  );
}

function ResultSummary({ result }: { result: Loaded<any> }) {
  const r = result.data;
  const rev = pick(r, 'revisionNo');
  const sel = pick(r, 'selection');
  const history: any[] = arr(r, 'history');
  const prev = history.length > 1 ? history[history.length - 2] : null;
  return (
    <SummaryCard icon="award" title="Result" status={rev != null ? <Stamp tone="info">Revision {rev}</Stamp> : undefined} to="/candidate/result" linkLabel="Open result">
      <Panel state={result} what="Your result" notFound={(e) => <p>{notPublishedText(e)} You will also get an SMS at the published minute.</p>}>
        {() => (
          <>
            <div className="figs">
              <div className="fig">
                <div className="v">{dec(pick(r, 'normalised'))}</div>
                <div className="caps">Normalised marks</div>
              </div>
              <div className="fig">
                <div className="v">{num(pick(r, 'rank'))}</div>
                <div className="caps">Rank</div>
              </div>
            </div>
            {sel ? (
              <p className="title-line">
                <Stamp tone="ok">Selected</Stamp>
                <span className="strong">{departmentName(sel)}</span>
              </p>
            ) : (
              <p className="title-line">
                <Stamp tone="neutral">Not selected</Stamp>
                <span className="small muted">in this revision</span>
              </p>
            )}
            {prev && Number(prev.normalised) !== Number(pick(r, 'normalised')) && (
              <p className="small muted">
                Your marks changed since revision {prev.revisionNo} (
                <span className="tnum strong" style={{ color: 'var(--ink)' }}>
                  {dec(prev.normalised)} to {dec(pick(r, 'normalised'))}
                </span>
                ){pick(r, 'reason') ? ` because ${String(pick(r, 'reason')).replace(/^./, (x) => x.toLowerCase())}` : ''}.
              </p>
            )}
          </>
        )}
      </Panel>
    </SummaryCard>
  );
}

function MessageSummary({ messages }: { messages: Loaded<any> }) {
  const list: any[] = arr(messages.data, 'intents');
  const latest = list[list.length - 1];
  return (
    <SummaryCard icon="bell" title="Latest message" status={list.length ? <span className="small muted">{num(list.length)} in all</span> : undefined} to="/candidate/messages" linkLabel="Open messages">
      <Panel state={messages} what="Your messages">
        {() =>
          latest ? (
            <>
              <p className="strong">{intentTitle(latest)}</p>
              <p className="small muted">{deliveryText(latest)}</p>
            </>
          ) : (
            <p className="muted">No messages yet. Result and admit-card news arrives here and by SMS.</p>
          )
        }
      </Panel>
    </SummaryCard>
  );
}
