import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api';
import { usePoll } from '../../hooks';
import { arr, dateTime, num } from '../../fmt';
import { districtName } from '../../reference';
import { Field, Kpis, Panel, Section, Stamp, Table, Updated } from '../../ui';

export function InvigilatorPage() {
  const navigate = useNavigate();
  const [token, setToken] = useState('');
  const [onlyPending, setOnlyPending] = useState(true);
  const attendance = usePoll(() => api('exam-ops', '/attendance/status'), 15000);
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    // Accept either the bare token or the full URL printed under the QR code.
    const t = token.trim().replace(/^.*\/verify\//, '');
    if (t) navigate(`/verify/${encodeURIComponent(t)}`);
  };
  const a: any = attendance.data;
  const rows: any[] = arr(a, 'centreShifts').filter((r: any) => !onlyPending || !r.reported);
  return (
    <main id="main" className="wrap page">
      <div className="page-head">
        <div>
          <h1>Invigilator</h1>
          <p className="meta">Scan the QR code with the phone camera, or type the code printed under it.</p>
        </div>
      </div>
      <div className="row">
        <Section n={1} title="Check an admit card" className="col">
          <form className="form" onSubmit={onSubmit}>
            <Field label="Code under the QR" htmlFor="qr" hint="Or paste the whole link">
              <input id="qr" type="text" className="mono" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
            </Field>
            <div className="actions">
              <button type="submit" className="btn primary" disabled={!token.trim()}>
                Check card
              </button>
            </div>
          </form>
        </Section>
        <Section n={2} title="Attendance received" className="col-2" tools={<Updated at={attendance.at} />}>
          <Panel state={attendance} what="Attendance">
            {() => (
              <div className="stack">
                <Kpis
                  thin
                  items={[
                    { label: 'Centre-shifts', value: num(a.total) },
                    { label: 'Reported', value: num(a.reported) },
                    { label: 'Still to report', value: num(a.pending), tone: Number(a.pending) === 0 ? 'ok' : 'warn' },
                  ]}
                />
                <label className="check">
                  <input type="checkbox" checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} /> Show only centre-shifts still to report
                </label>
                <Table
                  rows={rows.slice(0, 200)}
                  minWidth={640}
                  empty={onlyPending ? 'Every centre has reported.' : 'No centres.'}
                  rowKey={(r: any) => `${r.centreId}|${r.shiftId}`}
                  columns={[
                    { key: 'centreId', label: 'Centre', mono: true, render: (r: any) => <span title={r.centreName}>{r.centreId}</span> },
                    { key: 'district', label: 'District', render: (r: any) => districtName(r.district) },
                    { key: 'shiftId', label: 'Shift', mono: true },
                    { key: 'seated', label: 'Seated', num: true, render: (r: any) => num(r.seated) },
                    { key: 'present', label: 'Present · absent', num: true, render: (r: any) => (r.reported ? `${num(r.present)} · ${num(r.absent)}` : '—') },
                    { key: 'reported', label: 'Report', render: (r: any) => (r.reported ? <>seq <span className="mono">{r.centreSeq}</span> · {dateTime(r.receivedAt)}</> : <Stamp tone="warn" small>waiting</Stamp>) },
                  ]}
                />
              </div>
            )}
          </Panel>
        </Section>
      </div>
    </main>
  );
}
