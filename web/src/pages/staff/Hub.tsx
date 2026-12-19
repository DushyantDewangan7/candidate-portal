import { useState, type FormEvent } from 'react';
import { api, useSession } from '../../api';
import { useLoad } from '../../hooks';
import { humanize, num, pct } from '../../fmt';
import { Field, Kpis, Panel, Progress, Section, Table } from '../../ui';

/** Scanning hub: check an uploaded batch (stored, missing, conflicting). Uploads themselves come from the hub's own software. */
export function HubPage() {
  const session = useSession();
  const [input, setInput] = useState('');
  const [batchId, setBatchId] = useState('');
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setBatchId(input.trim());
  };
  return (
    <main id="main" className="page">
      <div className="page-head">
        <div>
          <h1>Scanning hub {session?.hubId ?? ''}</h1>
          <p className="meta">A batch is accepted sheet by sheet: a broken upload resumes from the first missing sheet, and the same sheet sent twice is stored once.</p>
        </div>
        <form className="inline-form" onSubmit={onSubmit} role="search" style={{ minWidth: 'min(360px, 100%)' }}>
          <Field label="Batch id" htmlFor="batch">
            <input id="batch" type="search" className="mono" value={input} onChange={(e) => setInput(e.target.value)} />
          </Field>
          <button type="submit" className="btn primary" disabled={!input.trim()}>
            Check batch
          </button>
        </form>
      </div>
      {batchId ? <Batch key={batchId} id={batchId} /> : <p className="note">Enter a batch id from your upload log to see what is stored and what is still missing.</p>}
    </main>
  );
}

function Batch({ id }: { id: string }) {
  const e = encodeURIComponent(id);
  const batch = useLoad(() => api('scanning', `/batches/${e}`));
  const missing = useLoad(() => api('scanning', `/batches/${e}/missing`));
  return (
    <>
      <Section icon="upload" title={<>Batch <span className="chip">{id}</span></>}>
        <Panel state={batch} what="The batch" notFound={<p>No batch with that id.</p>}>
          {(b: any) => (
            <div className="stack">
              <Progress value={pct(b.stored, b.expected)} label="Sheets stored" />
              <Kpis
                items={[
                  { label: 'In manifest', value: num(b.expected), icon: 'list' },
                  { label: 'Stored', value: num(b.stored), icon: 'check', sub: `${pct(b.stored, b.expected).toFixed(1)}% of the manifest` },
                  { label: 'Missing', value: num(b.missing), tone: Number(b.missing) === 0 ? 'ok' : 'warn', icon: 'clock' },
                  { label: 'Different image, same serial', value: num(b.conflicts), tone: Number(b.conflicts) > 0 ? 'danger' : undefined, icon: 'alert' },
                ]}
              />
              <Table
                rows={Object.entries((b.byStatus ?? {}) as Record<string, number>).map(([status, n]) => ({ status, n }))}
                rowKey={(r: any) => r.status}
                columns={[
                  { key: 'status', label: 'Sheet status', render: (r: any) => humanize(r.status) },
                  { key: 'n', label: 'Sheets', num: true, render: (r: any) => num(r.n) },
                ]}
              />
            </div>
          )}
        </Panel>
      </Section>
      <Section icon="scan" title="Still to upload">
        <Panel state={missing} what="Missing sheets">
          {(m: any) => (m.count === 0 ? <p className="ok-text">Every sheet in the manifest is stored.</p> : <p className="pre">{(m.missing ?? []).slice(0, 500).join(' ')}{m.count > 500 ? ' …' : ''}</p>)}
        </Panel>
      </Section>
    </>
  );
}
