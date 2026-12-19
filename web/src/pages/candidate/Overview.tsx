import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api, apiResponse, useSession } from '../../api';
import { useAction, useLoad, usePoll, type Loaded } from '../../hooks';
import { arr, clockTime, dateOnly, dateTime, dec, humanize, notPublishedText, num, pct, pick, rupees, yesNo } from '../../fmt';
import { departmentName, districtName, EXAM_FEE, OBJECTION_FEE, QUESTIONS, reportingTime, shiftText, shifts } from '../../reference';
import { DL, Field, Panel, Problem, Progress, Section, Stamp, StatusStamp } from '../../ui';
import { ApplyForm, PhotoInput, type Photo } from './ApplyForm';

/* payments: an order is CREATED → PENDING (an attempt is out) → PAID; FAILED can be paid again. */
const orderId = (o: any) => String(pick(o, 'id', 'orderId') ?? '');
const orderStatus = (o: any) => String(pick(o, 'status') ?? '').toUpperCase();
const isPaid = (o: any) => orderStatus(o) === 'PAID';
const byNewest = (a: any, b: any) => String(pick(b, 'createdAt') ?? '').localeCompare(String(pick(a, 'createdAt') ?? ''));

/* admit-cards: ISSUED (download link), QUEUED (run + position, maybe replacing an old version), NOT_AVAILABLE. */
type CardKind = 'ready' | 'queued' | 'replacing' | 'none';
function cardKind(c: any): CardKind {
  const s = String(pick(c, 'status') ?? '').toUpperCase();
  if (s === 'ISSUED') return 'ready';
  if (s === 'QUEUED') return pick(c, 'replacing') ? 'replacing' : 'queued';
  return 'none';
}

const intentTitle = (n: any) => {
  const kind = String(pick(n, 'kind') ?? '');
  if (kind === 'RESULT') return `Result published${pick(n, 'revisionNo') != null ? ` (revision ${pick(n, 'revisionNo')})` : ''}`;
  if (kind === 'CARD_REISSUED') return 'New admit card issued';
  if (kind === 'SELECTION') return `Selection changed${pick(n, 'revisionNo') != null ? ` (revision ${pick(n, 'revisionNo')})` : ''}`;
  return humanize(kind || 'Message');
};

export function CandidateOverview() {
  const session = useSession();
  const location = useLocation();
  const [ordersFast, setOrdersFast] = useState(false);
  const [cardFast, setCardFast] = useState(false);

  const app = useLoad(() => api('registration', '/applications/me'));
  const orders = usePoll(() => api('payments', '/orders/me'), ordersFast ? 4000 : 30000);
  const seat = useLoad(() => api('exam-ops', '/seats/me'));
  const card = usePoll(() => api('admit-cards', '/cards/me'), cardFast ? 5000 : 60000);
  const objections = usePoll(() => api('scoring', '/objections/me'), ordersFast ? 5000 : 60000);
  const result = useLoad(() => api('public-query', '/results/me'));
  const messages = usePoll(() => api('notifications', '/notifications/me'), 30000);

  const orderList: any[] = arr(orders.data, 'orders');
  const feeOrders = orderList.filter((o) => pick(o, 'purpose') === 'EXAM_FEE').sort(byNewest);
  const anyPending = orderList.some((o) => orderStatus(o) === 'PENDING');
  useEffect(() => setOrdersFast(anyPending), [anyPending]);
  const ck = card.data ? cardKind(card.data) : 'none';
  useEffect(() => setCardFast(ck === 'queued' || ck === 'replacing'), [ck]);

  // A fee that just went through confirms the application: reload it once.
  const feePaid = feeOrders.some(isPaid);
  const reloadApp = app.reload;
  useEffect(() => {
    if (feePaid) reloadApp();
  }, [feePaid, reloadApp]);

  // Tabs link to "/candidate#fee": scroll to that section.
  useEffect(() => {
    if (!location.hash) return;
    const el = document.getElementById(location.hash.slice(1));
    if (el) el.scrollIntoView({ block: 'start' });
  }, [location.hash, app.data]);

  const a: any = app.data;
  const noApplication = app.error?.status === 404;

  return (
    <main id="main" className="wrap page">
      <div className="page-head">
        <div>
          <h1>Your exam, step by step</h1>
          <p className="meta mono">
            Application {pick(a, 'candidateId') ?? session?.candidateId ?? '—'}
            {seat.data ? ` · Roll no ${pick(seat.data, 'candidateId') ?? session?.candidateId}` : ''}
          </p>
        </div>
        <p className="small muted">
          Need help? Helpdesk <span className="mono">1800-000-0000</span> (demo)
        </p>
      </div>

      <Journey app={a} feeOrders={feeOrders} seat={seat} card={card.data} objections={arr(objections.data, 'objections')} result={result} />

      <Section n={1} title="Application" id="application" tools={a && <StatusStamp status={pick(a, 'status')} small={false} />}>
        {noApplication ? <ApplyForm onDone={app.reload} /> : <Panel state={app} what="Your application">{(d) => <ApplicationView a={d} onChanged={app.reload} />}</Panel>}
      </Section>

      {!noApplication && (
        <>
          <div className="row stretch">
            <FeeSection app={a} orders={orders} feeOrders={feeOrders} />
            <CardSection card={card} seat={seat} />
            <ResultSummary result={result} />
          </div>

          <div className="row">
            <ObjectionsSection objections={objections} orders={orderList} reloadOrders={orders.reload} />
            <MessagesSection messages={messages} />
          </div>
        </>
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
    { label: 'Applied', done: !!app, detail: app ? dateTime(pick(app, 'submittedAt')) : 'Fill in the form below', mono: !!app },
    { label: waived ? 'Fee waived' : 'Fee paid', done: !!paidOrder || confirmed, detail: waived ? 'No fee to pay' : paidOrder ? `${rupees(paidOrder, EXAM_FEE)}, charged once` : `${rupees(null, EXAM_FEE)} exam fee` },
    { label: 'Seat allocated', done: !!s, detail: s ? `${districtName(pick(s, 'district'))}${shiftId ? `, shift ${String(shiftId).replace(/^S/, '')}` : ''}` : 'After fees close' },
    { label: 'Admit card', done: ck === 'ready', detail: ck === 'ready' ? `Version ${pick(card, 'version') ?? 1}` : ck === 'queued' ? 'Being generated' : ck === 'replacing' ? 'Being replaced' : s ? 'Not made yet' : 'After seats' },
    { label: 'Exam taken', done: !!r, detail: r ? 'Sheet scanned' : shiftId && shifts[shiftId] ? dateOnly(`${shifts[shiftId].date}T12:00:00+05:30`) : 'On your shift' },
    { label: 'Objections', done: !!r, detail: objections.length ? `${objections.length} filed` : 'Optional' },
    { label: 'Result', done: !!r, detail: r ? `Revision ${pick(r, 'revisionNo') ?? ''} is live` : 'Not published yet' },
  ];
  const current = steps.findIndex((x) => !x.done);
  return (
    <ol className="steps" aria-label="Progress">
      {steps.map((st, i) => {
        const cls = st.done ? 'done' : i === current ? 'current' : 'todo';
        return (
          <li key={st.label} className={cls} aria-current={i === current ? 'step' : undefined}>
            <span className="n">
              {String(i + 1).padStart(2, '0')}
              {st.done ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-label="done" role="img">
                  <path d="M5 12l5 5L20 7" />
                </svg>
              ) : i === current ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-label="next" role="img">
                  <path d="M5 12h12M13 7l5 5-5 5" />
                </svg>
              ) : null}
            </span>
            <strong>{st.label}</strong>
            <span className={`d${st.mono ? ' mono' : ''}`}>{st.detail}</span>
          </li>
        );
      })}
    </ol>
  );
}

/* ---------- application ---------- */

function ApplicationView({ a, onChanged }: { a: any; onChanged: () => void }) {
  const photo = useLoad(() => api('registration', '/applications/me/photo'), [pick(a, 'photoVersion')]);
  const [newPhoto, setNewPhoto] = useState<Photo | null>(null);
  const upload = useAction((p: Photo) => api('registration', '/applications/me/photo', { method: 'PUT', body: { photoBase64: p.base64, photoContentType: p.contentType } }));
  const prefs: string[] = arr(a, 'districtPrefs');
  const depts: string[] = arr(a, 'deptPrefs');
  const needs = [a.needsGroundFloor && 'ground floor', a.needsScribe && 'scribe'].filter(Boolean).join(', ');
  return (
    <div className="row">
      <div className="col-2">
        <DL
          rows={[
            ['Application', <span className="mono">{pick(a, 'candidateId')}</span>],
            ['Name', pick(a, 'name')],
            ['Date of birth', <span className="mono">{pick(a, 'dob')}</span>],
            ['Mobile', <span className="mono">{pick(a, 'phone')}{a.hasWhatsapp ? ' · WhatsApp' : ''}</span>],
            ['Districts', prefs.length ? prefs.map((d, i) => `${i + 1}. ${districtName(d)}`).join(' · ') : '—'],
            ['Departments', depts.length ? depts.map((d) => departmentName(d)).join('; ') : '—'],
            ['Needs', needs || 'None'],
            ['Fee waiver', yesNo(a.waiverEligible)],
            ['Submitted', <span className="mono">{dateTime(pick(a, 'submittedAt'))}</span>],
          ]}
        />
      </div>
      <div className="col stack">
        <div className="actions">
          {photo.data && pick(photo.data, 'url') ? (
            <img className="photo" src={pick(photo.data, 'url')} alt={`Your photo, version ${pick(photo.data, 'version') ?? pick(a, 'photoVersion') ?? 1}`} />
          ) : (
            <span className="small muted">{photo.error ? 'Photo cannot be shown right now.' : 'Loading photo…'}</span>
          )}
          <span className="small muted">
            Photo version <span className="mono">{pick(a, 'photoVersion') ?? 1}</span>
          </span>
        </div>
        <form
          className="form"
          onSubmit={async (e: FormEvent) => {
            e.preventDefault();
            if (!newPhoto) return;
            if (await upload.run(newPhoto)) {
              setNewPhoto(null);
              onChanged();
            }
          }}
        >
          <PhotoInput id="replace-photo" photo={newPhoto} onPhoto={setNewPhoto} />
          <p className="hint">A new photo replaces your admit card. The old card's QR code will show as replaced.</p>
          <Problem error={upload.error} what="The photo upload" />
          <div className="actions">
            <button type="submit" className="btn" disabled={!newPhoto || upload.busy}>
              {upload.busy ? 'Uploading…' : 'Replace photo'}
            </button>
            {upload.result && <span className="ok-text small">Photo replaced.</span>}
          </div>
        </form>
      </div>
    </div>
  );
}

/* ---------- exam fee ---------- */

function attemptText(t: any): Array<[string, string, boolean]> {
  const st = String(pick(t, 'status') ?? '').toUpperCase();
  const lines: Array<[string, string, boolean]> = [[String(pick(t, 'createdAt') ?? ''), 'Payment started', false]];
  if (st === 'SUCCESS') lines.push([String(pick(t, 'resolvedAt') ?? ''), 'Gateway confirmed payment', true]);
  else if (st === 'FAILED') lines.push([String(pick(t, 'resolvedAt') ?? ''), 'Declined by the bank. Nothing charged', false]);
  else lines.push(['', 'Waiting for the gateway to confirm. Nothing is charged twice', false]);
  return lines;
}

function FeeSection({ app, orders, feeOrders }: { app: any; orders: Loaded<any>; feeOrders: any[] }) {
  const paid = feeOrders.find(isPaid);
  const latest = paid ?? feeOrders[0];
  const st = latest ? orderStatus(latest) : '';
  const waived = app?.waiverEligible === true;
  // Attempts come with the single-order view only.
  const detail = useLoad(() => (latest ? api('payments', `/orders/${encodeURIComponent(orderId(latest))}`) : Promise.resolve(null)), [latest ? orderId(latest) : '', st]);
  const pay = useAction(async () => {
    // POST /orders returns the one exam-fee order, creating it the first time.
    const o = latest && !isPaid(latest) ? latest : await api('payments', '/orders', { body: { purpose: 'EXAM_FEE' } });
    const r = await apiResponse('payments', `/orders/${encodeURIComponent(orderId(o))}/pay`, { method: 'POST', body: {} });
    orders.reload();
    return { status: r.status, data: r.data };
  });
  const processing = !paid && (pay.result?.status === 202 || st === 'PENDING');
  const attempts: any[] = arr(detail.data, 'attempts');

  const stamp = waived ? (
    <Stamp tone="ok">Fee waived</Stamp>
  ) : paid ? (
    <Stamp tone="ok">{rupees(paid, EXAM_FEE)} · paid once</Stamp>
  ) : processing ? (
    <Stamp tone="warn">Processing</Stamp>
  ) : st === 'FAILED' ? (
    <Stamp tone="danger">Payment failed</Stamp>
  ) : (
    <Stamp tone="neutral">Not paid</Stamp>
  );

  return (
    <Section n={2} title="Exam fee" id="fee" className="col" tools={stamp}>
      {waived ? (
        <p>You said you are eligible for a fee waiver, so there is nothing to pay. Your application is confirmed without a fee.</p>
      ) : (
        <Panel state={orders} what="Your payments">
          {() => (
            <div className="stack">
              {processing && (
                <p className="note warn">
                  {pick(pay.result?.data, 'message') ?? 'Waiting for the bank to confirm.'} You will never be charged twice. This page checks by itself.
                </p>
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
                  Order <span className="mono" style={{ color: 'var(--ink)' }}>{orderId(latest)}</span>
                  {paid && pick(paid, 'paidAt') ? <> · paid {dateTime(pick(paid, 'paidAt'))}</> : null}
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

/* ---------- admit card ---------- */

function CardSection({ card, seat }: { card: Loaded<any>; seat: Loaded<any> }) {
  const c = card.data;
  const kind = c ? cardKind(c) : 'none';
  const version = Number(pick(c, 'version') ?? 0);
  const run = pick(c, 'run') ?? {};
  const done = pick(run, 'done');
  const total = pick(run, 'total');
  const position = pick(c, 'position');
  const url = pick(c, 'downloadUrl', 'url');
  const history: any[] = arr(c, 'history');
  const replaced = history.find((h) => Number(h.version) === version - 1);
  const replacing = pick(c, 'replacing');
  const stamp =
    kind === 'ready' ? <Stamp tone="ok">Ready · version {version || 1}</Stamp> : kind === 'queued' ? <Stamp tone="neutral">Being generated</Stamp> : kind === 'replacing' ? <Stamp tone="warn">Being replaced</Stamp> : c ? <Stamp tone="neutral">Not issued yet</Stamp> : null;

  return (
    <Section n={3} title="Admit card" id="card" className="col" tools={stamp}>
      <Panel state={card} what="Your admit card">
        {() => (
          <div className="stack">
            {kind === 'ready' && <CardDL c={c} seat={seat} />}
            {kind === 'ready' && version > 1 && (
              <p className="note">
                Version {version - 1} was replaced{replaced?.revokedAt ? ` on ${dateOnly(replaced.revokedAt)}` : ''}
                {replaced?.revokeReason ? ` (${humanize(replaced.revokeReason).toLowerCase()})` : ''}. Its QR code now shows as invalid if anyone scans it.
              </p>
            )}
            {(kind === 'queued' || kind === 'replacing') && (
              <>
                {kind === 'replacing' && (
                  <p>
                    Version <span className="mono">{pick(replacing, 'version')}</span> of your card was withdrawn{pick(replacing, 'reason') ? ` (${humanize(pick(replacing, 'reason')).toLowerCase()})` : ''}. A new version is being made.
                  </p>
                )}
                <p>
                  Your card is in the queue{position != null ? <>, about <strong className="mono">{num(Math.max(0, Number(position) - 1))}</strong> cards ahead of yours</> : ''}.
                </p>
                {total != null && (
                  <>
                    <Progress value={pct(done, total)} label="Cards generated" />
                    <p className="mono small muted">
                      {num(done)} of {num(total)} cards generated
                    </p>
                  </>
                )}
                {kind === 'replacing' && <p className="note">The new version is prepared ahead of everything else, usually in under 2 minutes. The old version will be refused at the gate.</p>}
                <p className="small muted">This page updates by itself. You don't need to refresh.</p>
              </>
            )}
            {kind === 'none' && <p>{pick(c, 'reason') === 'NO_SEAT' ? 'No admit card yet. Cards are made after seats are allocated; you will get an SMS.' : 'Your admit card has not been made yet. It will appear here, and you will get an SMS.'}</p>}
            {kind === 'ready' && (
              <div className="actions">
                {url ? (
                  <a className="btn primary" href={url} target="_blank" rel="noopener noreferrer">
                    Download admit card (PDF)
                  </a>
                ) : (
                  <span className="small muted">Download link not available right now.</span>
                )}
                <span className="small muted">The link works for a few minutes; come back here for a fresh one.</span>
              </div>
            )}
          </div>
        )}
      </Panel>
    </Section>
  );
}

/** Seat details as printed on the current card (falls back to the seat record). */
function CardDL({ c, seat }: { c: any; seat: Loaded<any> }) {
  const s = seat.data ?? {};
  const centreId = pick(c, 'centre.centreId') ?? pick(s, 'centreId');
  const centreName = pick(c, 'centre.centreName') ?? pick(s, 'centreName');
  const shiftId = pick(c, 'shiftId') ?? pick(s, 'shiftId');
  const gf = pick(s, 'groundFloor');
  return (
    <DL
      rows={[
        ['Centre', <><span className="mono">{centreId ?? '—'}</span>{centreName ? ` · ${centreName}` : ''}</>],
        ['Shift', shiftText(shiftId)],
        ['Report by', <span className="mono">{pick(c, 'reportingTime') ?? reportingTime(shiftId)}</span>],
        ['Seat', <>Room <span className="mono">{pick(c, 'room') ?? pick(s, 'room') ?? '—'}</span>, seat <span className="mono">{pick(c, 'seatNo') ?? pick(s, 'seatNo') ?? '—'}</span>{gf ? ' · ground floor' : ''}</>],
      ]}
    />
  );
}

/* ---------- result summary ---------- */

function ResultSummary({ result }: { result: Loaded<any> }) {
  const r = result.data;
  const rev = pick(r, 'revisionNo');
  const sel = pick(r, 'selection');
  const history: any[] = arr(r, 'history');
  const prev = history.length > 1 ? history[history.length - 2] : null;
  return (
    <Section n={4} title="Result" className="col" tools={rev != null ? <Stamp>Revision {rev}</Stamp> : undefined}>
      <Panel state={result} what="Your result" notFound={(e) => <p>{notPublishedText(e)} You will also get an SMS at the published minute.</p>}>
        {() => (
          <div className="stack">
            <div className="figs">
              <div className="fig">
                <div className="v">{dec(pick(r, 'normalised'))}</div>
                <div className="caps">normalised marks</div>
              </div>
              <div className="fig">
                <div className="v">{num(pick(r, 'rank'))}</div>
                <div className="caps">rank</div>
              </div>
            </div>
            {sel ? (
              <p className="boxed tone-ok">
                <strong className="caps tone-ok">Selected:</strong> {departmentName(sel)}
              </p>
            ) : (
              <p className="small muted">Not selected in this revision.</p>
            )}
            {prev && Number(prev.normalised) !== Number(pick(r, 'normalised')) && (
              <p className="small">
                Your marks changed since revision {prev.revisionNo} (
                <span className="mono">
                  {dec(prev.normalised)} → {dec(pick(r, 'normalised'))}
                </span>
                ){pick(r, 'reason') ? ` because ${String(pick(r, 'reason')).replace(/^./, (x) => x.toLowerCase())}` : ''}.
              </p>
            )}
            <Link to="/candidate/result" className="strong" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center', alignSelf: 'flex-start' }}>
              See exactly how it was worked out
            </Link>
          </div>
        )}
      </Panel>
    </Section>
  );
}

/* ---------- objections: AWAITING_PAYMENT → PAID → UPHELD (refunded) | REJECTED ---------- */

function ObjectionsSection({ objections, orders, reloadOrders }: { objections: Loaded<any>; orders: any[]; reloadOrders: () => void }) {
  const [q, setQ] = useState('');
  const [claim, setClaim] = useState('');
  const list: any[] = arr(objections.data, 'objections');

  const payFor = async (objectionId: string) => {
    const o = await api('payments', '/orders', { body: { purpose: 'OBJECTION', ref: objectionId } });
    const r = await apiResponse('payments', `/orders/${encodeURIComponent(orderId(o))}/pay`, { method: 'POST', body: {} });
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
    <Section n={5} title="Answer key objections" id="objections" className="col-2">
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
                        <td className="num mono">{rupees(null, OBJECTION_FEE)}</td>
                        <td>
                          {st === 'AWAITING_PAYMENT' ? (
                            <Stamp tone="warn" small>{pending ? 'Payment processing' : 'Fee not paid'}</Stamp>
                          ) : st === 'PAID' ? (
                            <Stamp tone="neutral" small>With the experts</Stamp>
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
                    <td className="num mono">{rupees(null, charged)}</td>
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

      <form className="form" onSubmit={onFile} aria-labelledby="obj-new">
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

/* ---------- messages ---------- */

function MessagesSection({ messages }: { messages: Loaded<any> }) {
  return (
    <Section n={6} title="Messages sent to you" id="messages" className="col">
      <Panel state={messages} what="Your messages">
        {(d) => {
          const list: any[] = arr(d, 'intents');
          if (!list.length) return <p className="muted small">No messages yet.</p>;
          return (
            <ul className="ruled roomy">
              {list
                .slice()
                .reverse()
                .map((n: any, i: number) => {
                  const attempts: any[] = arr(n, 'attempts');
                  return (
                    <li key={String(pick(n, 'id') ?? i)}>
                      <strong>{intentTitle(n)}</strong>
                      <span className="muted small">
                        {attempts.length
                          ? attempts
                              .map((t) => {
                                const ch = String(t.channel) === 'WHATSAPP' ? 'WhatsApp' : String(t.channel ?? '');
                                const when = t.deliveredAt ?? t.sentAt ?? t.queuedAt;
                                return `${ch} ${humanize(t.status).toLowerCase()} ${when ? `${dateOnly(when)}, ${clockTime(when, false)}` : ''}`.trim();
                              })
                              .join(' · ')
                          : String(pick(n, 'status')) === 'HELD' || pick(n, 'releaseAt')
                            ? `Will be sent ${pick(n, 'releaseAt') ? `at ${dateTime(pick(n, 'releaseAt'))}` : 'at the published minute'}`
                            : humanize(pick(n, 'status'))}
                      </span>
                    </li>
                  );
                })}
            </ul>
          );
        }}
      </Panel>
      <p className="small muted">Each message is sent at most once on each channel. If SMS is not delivered in 10 minutes, it goes on WhatsApp.</p>
    </Section>
  );
}
