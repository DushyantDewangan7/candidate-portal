import { useState, type FormEvent } from 'react';
import { api, type Service } from '../../api';
import { useLoad } from '../../hooks';
import { arr, dateTime, dec, humanize, num, pick, signed, yesNo } from '../../fmt';
import { departmentName, districtName, reportingTime, shiftText } from '../../reference';
import { DL, Field, Panel, Section, StatusStamp, Table } from '../../ui';

export function HelpdeskPage() {
  const [input, setInput] = useState('');
  const [id, setId] = useState('');
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setId(input.trim());
  };
  return (
    <main id="main" className="wrap page">
      <div className="page-head">
        <div>
          <h1>Helpdesk</h1>
          <p className="meta">One candidate at a time. Everything here is read-only.</p>
        </div>
        <form className="inline-form" onSubmit={onSubmit} role="search" style={{ minWidth: 320 }}>
          <Field label="Candidate id" htmlFor="cid">
            <input id="cid" type="search" className="mono" placeholder="C0000001" value={input} onChange={(e) => setInput(e.target.value)} />
          </Field>
          <button type="submit" className="btn primary" disabled={!input.trim()}>
            Look up
          </button>
        </form>
      </div>
      {id ? <Lookup key={id} id={id} /> : <p className="muted">Enter a candidate id to see their application, seat, admit card, messages and marks.</p>}
    </main>
  );
}

function useFor(service: Service, path: string) {
  return useLoad(() => api(service, path));
}

function Lookup({ id }: { id: string }) {
  const e = encodeURIComponent(id);
  const app = useFor('registration', `/applications/${e}`);
  const seat = useFor('exam-ops', `/seats/${e}`);
  const card = useFor('admit-cards', `/cards/${e}`);
  const publicCard = useFor('public-query', `/cards/${e}/status`);
  const notes = useFor('notifications', `/notifications/${e}`);
  const explain = useFor('scoring', `/results/${e}/explain`);
  const sheet = useFor('scanning', `/candidates/${e}/sheet`);
  const a: any = app.data;
  const s: any = seat.data;
  return (
    <>
      <div className="row">
        <Section n={1} title="Application" className="col" tools={a && <StatusStamp status={a.status} small={false} />}>
          <Panel state={app} what="The application" notFound={<p>No application for <span className="mono">{id}</span>.</p>}>
            {() => (
              <DL
                rows={[
                  ['Candidate', <span className="mono">{pick(a, 'candidateId')}</span>],
                  ['Name', pick(a, 'name')],
                  ['Date of birth', <span className="mono">{pick(a, 'dob')}</span>],
                  ['Mobile', <span className="mono">{pick(a, 'phone')}{a.hasWhatsapp ? ' · WhatsApp' : ''}</span>],
                  ['Districts', arr(a, 'districtPrefs').map((d) => districtName(d)).join(', ') || '—'],
                  ['Departments', arr(a, 'deptPrefs').map((d) => departmentName(d)).join('; ') || '—'],
                  ['Needs', [a.needsGroundFloor && 'ground floor', a.needsScribe && 'scribe'].filter(Boolean).join(', ') || 'None'],
                  ['Fee waiver', yesNo(a.waiverEligible)],
                  ['Submitted', <span className="mono">{dateTime(pick(a, 'submittedAt'))}</span>],
                  ['Photo version', <span className="mono">{pick(a, 'photoVersion') ?? '—'}</span>],
                ]}
              />
            )}
          </Panel>
        </Section>
        <Section n={2} title="Seat" className="col">
          <Panel state={seat} what="The seat" notFound={<p className="muted">No seat allocated yet.</p>}>
            {() => (
              <DL
                rows={[
                  ['Roll number', <span className="mono">{pick(s, 'candidateId') ?? '—'}</span>],
                  ['Centre', <><span className="mono">{pick(s, 'centreId', 'centreCode', 'centre.id') ?? '—'}</span>{pick(s, 'centreName', 'centre.name') ? ` · ${pick(s, 'centreName', 'centre.name')}` : ''}</>],
                  ['Shift', shiftText(pick(s, 'shiftId'))],
                  ['Report by', <span className="mono">{reportingTime(pick(s, 'shiftId'))}</span>],
                  ['Seat', <>Room <span className="mono">{pick(s, 'room') ?? '—'}</span>, seat <span className="mono">{pick(s, 'seatNo', 'seat') ?? '—'}</span></>],
                  ['Status', <StatusStamp status={pick(s, 'status') ?? 'allocated'} />],
                ]}
              />
            )}
          </Panel>
        </Section>
        <Section n={3} title="Admit card" className="col" tools={card.data ? <StatusStamp status={pick(card.data, 'status')} small={false} /> : undefined}>
          <Panel state={card} what="The admit card" notFound={<p className="muted">No card yet.</p>}>
            {(c: any) => (
              <div className="stack">
                <DL
                  rows={[
                    c.version != null && ['Version', <span className="mono">{c.version}</span>],
                    c.centre && ['Centre', <><span className="mono">{c.centre.centreId}</span> · {c.centre.centreName}</>],
                    c.shiftId && ['Shift', shiftText(c.shiftId)],
                    (c.room || c.seatNo) && ['Seat', <>Room <span className="mono">{c.room}</span>, seat <span className="mono">{c.seatNo}</span></>],
                    c.issuedAt && ['Issued', <span className="mono">{dateTime(c.issuedAt)}</span>],
                    c.status === 'QUEUED' && ['In queue', <>position <span className="mono">{pick(c, 'position') ?? '—'}</span>{pick(c, 'run.total') != null ? <>, run at <span className="mono">{pick(c, 'run.done')}/{pick(c, 'run.total')}</span></> : null}</>],
                    c.reason && ['Why not', humanize(c.reason)],
                  ]}
                />
                <Table
                  rows={arr(c, 'history')}
                  empty="No versions yet."
                  rowKey={(h: any) => String(h.version)}
                  columns={[
                    { key: 'version', label: 'Version', mono: true },
                    { key: 'status', label: 'Status', render: (h: any) => <StatusStamp status={h.status} /> },
                    { key: 'issuedAt', label: 'Issued', mono: true, render: (h: any) => dateTime(h.issuedAt) },
                    { key: 'revokeReason', label: 'Replaced because', render: (h: any) => (h.revokeReason ? humanize(h.revokeReason) : '—') },
                  ]}
                />
              </div>
            )}
          </Panel>
          <span className="caps">As the gate check sees it</span>
          <Panel state={publicCard} what="The public status" notFound={<p className="muted small">Not in the public lookup yet.</p>}>
            {(d: any) => (
              <p className="small">
                <StatusStamp status={d.status} /> {d.version != null ? <>version <span className="mono">{d.version}</span></> : null}
                {d.message ? ` · ${d.message}` : ''}
                {d.replacedAt ? ` · replaced ${dateTime(d.replacedAt)}` : ''}
              </p>
            )}
          </Panel>
        </Section>
      </div>

      <div className="row">
        <Section n={4} title="Messages sent" className="col-2">
          <Panel state={notes} what="Messages">
            {(d) => (
              <Table
                rows={arr(d, 'intents')}
                minWidth={600}
                empty="No messages."
                rowKey={(n: any) => String(n.id)}
                columns={[
                  { key: 'kind', label: 'Message', render: (n: any) => `${humanize(n.kind)}${n.revisionNo != null ? ` · revision ${n.revisionNo}` : ''}` },
                  {
                    key: 'attempts',
                    label: 'Channels',
                    render: (n: any) =>
                      arr(n, 'attempts')
                        .map((t: any) => `${t.channel === 'WHATSAPP' ? 'WhatsApp' : t.channel} ${String(t.status).toLowerCase()}${t.deliveredAt ? ` ${dateTime(t.deliveredAt)}` : ''}${t.lastError ? ` (${t.lastError})` : ''}`)
                        .join(' · ') || (n.releaseAt ? `held until ${dateTime(n.releaseAt)}` : '—'),
                  },
                  { key: 'status', label: 'Status', render: (n: any) => <StatusStamp status={n.status} /> },
                ]}
              />
            )}
          </Panel>
        </Section>
        <Section n={5} title="Answer sheet" className="col">
          <Panel state={sheet} what="The answer sheet" notFound={(e) => <p className="muted">{e.message}.</p>}>
            {(d) => (
              <ul className="ruled">
                {arr(d, 'sheets').map((x: any) => (
                  <li key={x.sheetId} className="actions" style={{ justifyContent: 'space-between' }}>
                    <span>
                      <span className="mono">{x.serial ?? x.sheetId}</span> <span className="mono small muted">{x.shiftId}</span> <StatusStamp status={x.status} />
                    </span>
                    {x.imageUrl && (
                      <a href={x.imageUrl} target="_blank" rel="noopener noreferrer">
                        Open image
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </Section>
      </div>

      <Section n={6} title="Why the marks changed">
        <Panel state={explain} what="The marks explanation" notFound={(e) => <p className="muted">{e.message}.</p>}>
          {(x: any) => (
            <div className="stack">
              <DL
                rows={[
                  ['Revision', <><span className="mono">{x.revisionNo}</span> · {x.revisionReason}</>],
                  ['Raw marks', <span className="mono">{x.raw?.before ? `${dec(x.raw.before.marks)} on the provisional key → ` : ''}{dec(x.raw?.after?.marks)} on the final key</span>],
                  ['Normalised', <span className="mono">{dec(x.normalisation?.normalised)} (shift {x.normalisation?.shiftId}: mean {dec(x.normalisation?.shift?.mean)}, SD {dec(x.normalisation?.shift?.sd)}; all: mean {dec(x.normalisation?.overall?.mean)}, SD {dec(x.normalisation?.overall?.sd)})</span>],
                  ['Rank', <span className="mono">{num(x.rank)}</span>],
                  ['Selected', x.selection ? departmentName(x.selection) : 'No'],
                ]}
              />
              <Table
                rows={arr(x, 'changes')}
                empty="The final key changed nothing on this sheet."
                rowKey={(c: any) => String(c.q)}
                columns={[
                  { key: 'q', label: 'Q', mono: true },
                  { key: 'change', label: 'What the experts changed' },
                  { key: 'marked', label: 'Marked', mono: true },
                  { key: 'deltaQ', label: 'Change', num: true, render: (c: any) => signed(Number(c.deltaQ ?? c.afterQ - c.beforeQ) / 4) },
                ]}
              />
            </div>
          )}
        </Panel>
      </Section>
    </>
  );
}
