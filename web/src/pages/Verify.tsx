import { Link, useParams } from 'react-router-dom';
import { api } from '../api';
import { useLoad } from '../hooks';
import { dateOnly, dateTime, pick } from '../fmt';
import { reportingTime, shiftText } from '../reference';
import { AppBar, DL, Icon, Problem } from '../ui';

/** Public QR check page: phone first, masked details only. */
export function VerifyPage() {
  const { token = '' } = useParams();
  const check = useLoad(() => api('public-query', `/verify/${encodeURIComponent(token)}`, { token: null }), [token]);
  // Stamp the check with the shared system clock when it answers; else this phone's clock.
  const clock = useLoad(() => api('ops', '/clock', { token: null }));
  const checkedAt = clock.data ? new Date((clock.data as any).now).getTime() : check.at ?? Date.now();

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <AppBar showUser={false} />
      <main id="main" className="page narrow">
        <div className="card verify-card" aria-live="polite">
        <div className="sec-head">
          <h2>Admit card check</h2>
          <span className="small muted">Masked details only</span>
        </div>
        {check.data === undefined && !check.error && <p className="loading">Checking the card…</p>}
        {check.error && check.error.status !== 404 && check.error.status !== 400 && (
          <>
            <Problem error={check.error} what="The check" />
            <p className="small muted">Could not check this card. Do not admit on this basis: ask the centre superintendent to check by roll number.</p>
          </>
        )}
        {check.error && (check.error.status === 404 || check.error.status === 400) && <Unknown checkedAt={checkedAt} />}
        {check.data !== undefined && <Verdict d={check.data} checkedAt={checkedAt} />}
        </div>
      </main>
    </>
  );
}

function Unknown({ checkedAt }: { checkedAt: number }) {
  return (
    <>
      <div className="verdict tone-danger">
        <CrossIcon />
        <h1>Not recognised</h1>
        <span className="when">Checked {dateTime(checkedAt)} IST</span>
      </div>
      <p className="note danger">
        <strong>Do not admit with this card.</strong> This code does not match any admit card the Board issued.
      </p>
      <p className="small muted">Damaged print? Ask the candidate for their roll number and check with the centre superintendent.</p>
    </>
  );
}

function Verdict({ d, checkedAt }: { d: any; checkedAt: number }) {
  const status = String(pick(d, 'status', 'state', 'verdict') ?? (d?.valid === true ? 'VALID' : d?.valid === false ? 'INVALID' : 'UNKNOWN')).toUpperCase();
  const valid = status === 'VALID';
  const version = pick(d, 'version', 'cardVersion');
  const latest = pick(d, 'latestVersion', 'currentVersion');
  const centre = pick(d, 'centre');
  const centreId = pick(d, 'centreId', 'centreCode', 'centre.id', 'centre.code');
  const centreName = pick(d, 'centreName', 'centre.name');
  const shiftId = pick(d, 'shiftId', 'shift');
  const room = pick(d, 'room', 'seat.room');
  const seat = pick(d, 'seatNo', 'seat.seatNo', 'seat.no');
  const title = valid
    ? 'Valid admit card'
    : status === 'REPLACED' || status === 'SUPERSEDED'
      ? 'Not valid: replaced'
      : status === 'WITHDRAWN'
        ? 'Not valid: withdrawn'
        : status === 'REVOKED' || status === 'CANCELLED'
          ? 'Not valid: cancelled'
          : `Not valid: ${status.toLowerCase().replace(/_/g, ' ')}`;

  return (
    <>
      <div className={`verdict ${valid ? 'tone-ok' : 'tone-danger'}`}>
        {valid ? <OkIcon /> : <CrossIcon />}
        <h1>{title}</h1>
        {!valid && (status === 'REPLACED' || status === 'SUPERSEDED') && version != null ? (
          <span className="when">
            This is version {version}.{pick(d, 'replacedAt') ? ` It was replaced on ${dateOnly(pick(d, 'replacedAt'))}.` : ''}
          </span>
        ) : !valid && pick(d, 'reason') ? (
          <span className="when">{pick(d, 'reason')}</span>
        ) : null}
        <span className="when">Checked {dateTime(checkedAt)} IST</span>
      </div>
      <DL
        rows={[
          ['Roll number', <span className="chip">{pick(d, 'rollNo', 'roll') ?? '—'}</span>],
          ['Name', pick(d, 'name', 'maskedName') ?? '—'],
          valid && (centreId || centreName || typeof centre === 'string')
            ? ['Centre', <>{centreId && <span className="mono">{centreId}</span>}{centreId && centreName ? ' · ' : ''}{centreName ?? (typeof centre === 'string' ? centre : '')}</>]
            : null,
          valid && shiftId ? ['Shift', <>{shiftText(shiftId)}, report by <strong className="tnum">{reportingTime(shiftId)}</strong></>] : null,
          valid && (room || seat) ? ['Seat', <>Room <strong className="tnum">{room ?? '—'}</strong>, seat <strong className="tnum">{seat ?? '—'}</strong></>] : null,
          version != null ? ['Card', `Version ${version}${latest != null ? ` of ${latest}` : ''}${!valid && (status === 'REPLACED' || status === 'SUPERSEDED') ? ' · replaced' : ''}`] : null,
        ]}
      />
      {valid ? (
        <>
          <p className="note info" style={{ display: 'flex', gap: 10 }}>
            <Icon name="user" size={18} />
            <span>The photo is not shown here. Match the candidate's face with the photo printed on the card.</span>
          </p>
          <p className="small muted">This page shows only what is needed to check a card. Invigilators who <Link to="/login">sign in</Link> can see more.</p>
        </>
      ) : (
        <>
          <p className="note warn">
            <strong>Do not admit with this card.</strong>{' '}
            {status === 'REPLACED' || status === 'SUPERSEDED' ? `Ask the candidate for version ${latest ?? 'the latest'}. Its centre and seat are on that card.` : 'Send the candidate to the centre superintendent.'}
          </p>
          <p className="small muted">The same check runs for cards from a cancelled centre and for withdrawn selections.</p>
        </>
      )}
    </>
  );
}

function OkIcon() {
  return (
    <span className="icon-ring">
      <Icon name="check" size={28} strokeWidth={2.5} />
    </span>
  );
}

function CrossIcon() {
  return (
    <span className="icon-ring">
      <Icon name="x" size={28} strokeWidth={2.5} />
    </span>
  );
}
