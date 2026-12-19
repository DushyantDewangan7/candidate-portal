import type { Loaded } from '../../hooks';
import { arr, dateOnly, humanize, num, pct, pick } from '../../fmt';
import { reportingTime, shiftText } from '../../reference';
import { DL, Icon, PageHead, Panel, Progress, Section } from '../../ui';
import { cardKind, cardStamp, useCard, useSeat } from './shared';

export function CandidateAdmitCard() {
  const card = useCard();
  const seat = useSeat();
  return (
    <main id="main" className="page">
      <PageHead title="Admit card" meta="Your centre, shift and seat. Download the card and bring it printed to the centre." />
      <CardSection card={card} seat={seat} />
    </main>
  );
}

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

  return (
    <Section title="Card status" id="card" icon="card" tools={cardStamp(c)}>
      <Panel state={card} what="Your admit card">
        {() => (
          <div className="stack">
            {kind === 'ready' && <CardDL c={c} seat={seat} />}
            {kind === 'ready' && version > 1 && (
              <p className="note info">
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
                    <p className="small muted tnum">
                      {num(done)} of {num(total)} cards generated
                    </p>
                  </>
                )}
                {kind === 'replacing' && <p className="note info">The new version is prepared ahead of everything else, usually in under 2 minutes. The old version will be refused at the gate.</p>}
                <p className="small muted">This page updates by itself. You don't need to refresh.</p>
              </>
            )}
            {kind === 'none' && <p>{pick(c, 'reason') === 'NO_SEAT' ? 'No admit card yet. Cards are made after seats are allocated; you will get an SMS.' : 'Your admit card has not been made yet. It will appear here, and you will get an SMS.'}</p>}
            {kind === 'ready' && (
              <div className="actions">
                {url ? (
                  <a className="btn primary" href={url} target="_blank" rel="noopener noreferrer">
                    <Icon name="download" size={18} />
                    Download admit card
                    <span className="visually-hidden"> (PDF, opens in a new tab)</span>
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
export function CardDL({ c, seat }: { c: any; seat: Loaded<any> }) {
  const s = seat.data ?? {};
  const centreId = pick(c, 'centre.centreId') ?? pick(s, 'centreId');
  const centreName = pick(c, 'centre.centreName') ?? pick(s, 'centreName');
  const shiftId = pick(c, 'shiftId') ?? pick(s, 'shiftId');
  const gf = pick(s, 'groundFloor');
  return (
    <DL
      rows={[
        ['Centre', <span className="stack" style={{ gap: 2 }}><span>{centreName ?? '—'}</span>{centreId ? <span className="mono small muted">{centreId}</span> : null}</span>],
        ['Shift', shiftText(shiftId)],
        ['Report by', <span className="tnum strong">{shiftId ? reportingTime(shiftId) : String(pick(c, 'reportingTime') ?? '—').slice(-5)}</span>],
        ['Seat', <>Room <strong className="tnum">{pick(c, 'room') ?? pick(s, 'room') ?? '—'}</strong>, seat <strong className="tnum">{pick(c, 'seatNo') ?? pick(s, 'seatNo') ?? '—'}</strong>{gf ? ', ground floor' : ''}</>],
      ]}
    />
  );
}
