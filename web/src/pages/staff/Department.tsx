import { useState } from 'react';
import { api, useSession } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { arr, dateTime, num } from '../../fmt';
import { departmentName } from '../../reference';
import { Panel, Problem, Section, Stamp, StatusStamp, Table, Updated } from '../../ui';

interface Row {
  key: string;
  seq: number;
  revisionNo: number;
  candidateId: string | null;
  from: string | null;
  to: string | null;
  pushStatus: string;
  voided: boolean;
  sentAt: string | null;
}

/** Each feed event carries the exact signed body the webhook sends: `{seq, revisionNo, changes:[{candidateId, from, to}], voided?}`. */
function rowsOf(events: any[]): Row[] {
  const out: Row[] = [];
  for (const ev of events) {
    let body: any = {};
    try {
      body = typeof ev.body === 'string' ? JSON.parse(ev.body) : ev.body ?? {};
    } catch {
      body = {};
    }
    const changes: any[] = arr(body, 'changes');
    if (!changes.length) {
      out.push({ key: `${ev.seq}`, seq: ev.seq, revisionNo: ev.revisionNo, candidateId: null, from: null, to: null, pushStatus: ev.pushStatus, voided: !!body.voided, sentAt: body.sentAt ?? null });
    }
    changes.forEach((c, i) =>
      out.push({ key: `${ev.seq}:${i}`, seq: ev.seq, revisionNo: ev.revisionNo, candidateId: c.candidateId, from: c.from, to: c.to, pushStatus: ev.pushStatus, voided: false, sentAt: body.sentAt ?? null }),
    );
  }
  return out;
}

export function DepartmentPage() {
  const session = useSession();
  const dept = session?.departmentId ?? '';
  const [extra, setExtra] = useState<any[]>([]);
  const first = useLoad(() => api('notifications', '/departments/me/events', { query: { after: 0, limit: 500 } }));
  const all = [...arr(first.data, 'events'), ...extra];
  const lastSeq = all.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0);
  const more = useAction(async () => {
    const r = await api('notifications', '/departments/me/events', { query: { after: lastSeq, limit: 500 } });
    const add: any[] = arr(r, 'events');
    setExtra((x) => [...x, ...add.filter((e) => Number(e.seq) > lastSeq)]);
    return add.length;
  });
  const rows = rowsOf(all);
  const gained = rows.filter((r) => r.to === dept).length;
  const lost = rows.filter((r) => r.from === dept && r.to !== dept).length;

  return (
    <main id="main" className="page">
      <div className="page-head">
        <div>
          <h1>{dept ? departmentName(dept) : 'Department'}</h1>
          <p className="meta"><span className="chip">{dept || 'No department on this login'}</span></p>
        </div>
        <p className="small muted" style={{ maxWidth: 480 }}>
          We push each change to your webhook in sequence order, signed, and retry for 7 days. This feed is the same list with the same signatures, for catching up after downtime.
        </p>
      </div>

      <Section
        icon="landmark"
        title="Selection changes"
        tools={
          <>
            <span className="small muted">
              Up to sequence <strong className="tnum" style={{ color: 'var(--ink)' }}>{num(lastSeq)}</strong>, <strong className="tnum tone-ok">{num(gained)}</strong> joined, <strong className="tnum tone-danger">{num(lost)}</strong> left
            </span>
            <Updated at={first.at} />
            <button type="button" className="btn sm" disabled={more.busy} onClick={() => more.run()}>
              {more.busy ? 'Fetching…' : 'Fetch newer'}
            </button>
          </>
        }
      >
        <Problem error={more.error} what="Newer changes" />
        {more.result === 0 && <p className="small muted">Nothing newer.</p>}
        <Panel state={first} what="The selection feed">
          {() => (
            <Table
              rows={rows}
              minWidth={760}
              empty="No selection changes released yet. They appear at the published minute."
              rowKey={(r: Row) => r.key}
              columns={[
                { key: 'seq', label: 'Seq', mono: true },
                { key: 'revisionNo', label: 'Revision', mono: true },
                { key: 'candidateId', label: 'Candidate', mono: true, render: (r: Row) => r.candidateId ?? (r.voided ? 'voided' : '—') },
                {
                  key: 'change',
                  label: 'Change',
                  render: (r: Row) =>
                    r.voided ? (
                      <span className="muted">Revision withdrawn before its minute: nothing changes</span>
                    ) : r.to === dept ? (
                      <span className="title-line" style={{ gap: 6 }}><Stamp tone="ok" small>Joined</Stamp><span>Selected for you{r.from ? ` (was ${r.from})` : ''}</span></span>
                    ) : r.from === dept ? (
                      <span className="title-line" style={{ gap: 6 }}><Stamp tone="danger" small>Left</Stamp><span>No longer selected for you{r.to ? ` (now ${r.to})` : ''}</span></span>
                    ) : (
                      `${r.from ?? 'none'} → ${r.to ?? 'none'}`
                    ),
                },
                { key: 'pushStatus', label: 'Webhook', render: (r: Row) => <StatusStamp status={r.pushStatus} /> },
                { key: 'sentAt', label: 'Signed at', mono: true, render: (r: Row) => dateTime(r.sentAt) },
              ]}
            />
          )}
        </Panel>
      </Section>
    </main>
  );
}
