import { useEffect, useMemo, useState } from 'react';
import { Outlet, useOutletContext } from 'react-router-dom';
import { api } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { arr, dateTime, num, pick } from '../../fmt';
import { QUESTIONS, shiftIds, shiftText } from '../../reference';
import { Field, Panel, Problem, Section, Stamp, StatusStamp, Table } from '../../ui';
import { AnswerGrid, formatKey, parseKey, type KeyEntry } from './answers';

/** The shift picked in the page head stays picked while moving between the expert's pages. */
interface ExpertContext {
  shiftId: string;
}

export function ExpertLayout() {
  const [shiftId, setShiftId] = useState(shiftIds[0]);
  return (
    <main id="main" className="page">
      <div className="page-head">
        <div>
          <h1>Answer keys</h1>
          <p className="meta">One key per shift, {QUESTIONS} questions. Publishing a new version never edits an old one.</p>
        </div>
        <div className="field" style={{ minWidth: 260 }}>
          <label htmlFor="shift">Shift</label>
          <select id="shift" value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
            {shiftIds.map((s) => (
              <option key={s} value={s}>
                {s} · {shiftText(s)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <Outlet context={{ shiftId } satisfies ExpertContext} />
    </main>
  );
}

const useShift = () => useOutletContext<ExpertContext>().shiftId;

export function ExpertKey() {
  const shiftId = useShift();
  const key = useLoad(() => api('scoring', `/keys/${shiftId}`), [shiftId]);
  const [text, setText] = useState('');
  const parsed = useMemo(() => parseKey(text), [text]);
  const publish = useAction((status: 'PROVISIONAL' | 'FINAL') => api('scoring', '/keys', { body: { shiftId, status, entries: parsed.items } }));

  const k: any = key.data;
  const entries: KeyEntry[] = arr(k, 'entries', 'answers');
  // Load the current key into the editor whenever the shift or the stored key changes.
  useEffect(() => {
    setText(entries.length ? formatKey(entries) : '');
    publish.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shiftId, key.at]);

  const valid = parsed.errors.length === 0;
  const onPublish = async (status: 'PROVISIONAL' | 'FINAL') => {
    if (await publish.run(status)) key.reload();
  };

  return (
    <Section
      id="key"
      icon="key"
      title={`Key for shift ${shiftId}`}
      tools={k ? <><StatusStamp status={pick(k, 'status')} small={false} />{pick(k, 'version') != null && <span className="chip">v{pick(k, 'version')}</span>}</> : undefined}
    >
      <Panel state={key} what="The current key" notFound={<p className="small muted">No key published for this shift yet. Type or paste one below.</p>}>
        {() => (
          <p className="small muted">
            Published {dateTime(pick(k, 'publishedAt', 'createdAt'))}
            {pick(k, 'publishedBy') ? ` by ${pick(k, 'publishedBy')}` : ''}. {entries.filter((e) => e.dropped).length} dropped, {entries.filter((e) => e.correct?.length > 1).length} with several answers.
          </p>
        )}
      </Panel>
      <div className="grid-main even">
        <div className="stack">
          <Field label={`Answers 1 to ${QUESTIONS}`} htmlFor="keytext" hint="Ten per line is easiest to check. A B C D; ? drops a question; A|D accepts both.">
            <textarea
              id="keytext"
              className="mono"
              rows={16}
              spellCheck={false}
              value={text}
              onChange={(e) => setText(e.target.value)}
              aria-invalid={!valid && text.length > 0}
              aria-describedby="key-status"
              placeholder={'A B C D A B C D A B\nC D ? A|D B C D A B C\n…'}
            />
          </Field>
          <p id="key-status" className={valid ? 'ok-text small' : 'field-error'} aria-live="polite">
            {valid ? `${QUESTIONS} of ${QUESTIONS} answers, ready to publish.` : parsed.errors.join(' ')}
          </p>
          <Problem error={publish.error} what="The key" />
          {publish.result && (
            <p className="boxed tone-ok">
              {pick(publish.result, 'created') === false ? 'Same key as the latest version: nothing changed' : `Published ${String(pick(publish.result, 'key.status') ?? '').toLowerCase()} key for ${shiftId}, version ${pick(publish.result, 'key.version') ?? '?'}`}
              {pick(publish.result, 'run.id') ? '. Rescoring every sheet of the shift' : ''}
              {Number(pick(publish.result, 'objectionsDecided') ?? 0) > 0 ? `. ${pick(publish.result, 'objectionsDecided')} objections decided` : ''}.
            </p>
          )}
          <div className="actions tight">
            <button type="button" className="btn" disabled={!valid || publish.busy} onClick={() => onPublish('PROVISIONAL')}>
              Publish provisional key
            </button>
            <button type="button" className="btn primary" disabled={!valid || publish.busy} onClick={() => onPublish('FINAL')}>
              Publish final key
            </button>
          </div>
          <p className="hint">The provisional key opens objections. The final key is what marks are scored on; scoring re-runs for every sheet of the shift.</p>
        </div>
        <div className="box stack">
          <span className="caps">Check before publishing</span>
          {parsed.tokens.length ? <AnswerGrid tokens={parsed.tokens} bad={parsed.bad} label="Parsed answers" /> : <p className="small muted">The parsed key shows here as you type.</p>}
        </div>
      </div>
    </Section>
  );
}

export function ExpertObjections() {
  const shiftId = useShift();
  const key = useLoad(() => api('scoring', `/keys/${shiftId}`), [shiftId]);
  const objections = useLoad(() => api('scoring', '/objections', { query: { shiftId } }), [shiftId]);
  const entries: KeyEntry[] = arr(key.data, 'entries', 'answers');
  return (
    <Section id="objections" icon="flag" title={`Objections for shift ${shiftId}`}>
      <Panel state={objections} what="Objections">
        {(d) => {
          const list: any[] = arr(d, 'objections');
          const byQ = new Map<number, any[]>();
          for (const o of list) byQ.set(Number(o.questionNo), [...(byQ.get(Number(o.questionNo)) ?? []), o]);
          const rows = [...byQ.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]).map(([q, items]) => ({ q, items }));
          return (
            <Table
              rows={rows}
              minWidth={680}
              empty="No objections for this shift."
              rowKey={(r: any) => String(r.q)}
              columns={[
                { key: 'q', label: 'Q', mono: true },
                { key: 'key', label: 'Key now', mono: true, render: (r: any) => { const e = entries.find((x) => x.q === r.q); return e ? (e.dropped ? 'dropped' : e.correct.join(' or ')) : '—'; } },
                { key: 'n', label: 'Objections', num: true, render: (r: any) => num(r.items.length) },
                { key: 'paid', label: 'Paid', num: true, render: (r: any) => num(r.items.filter((o: any) => o.status !== 'AWAITING_PAYMENT').length) },
                { key: 'claims', label: 'Claims (first three)', render: (r: any) => <span className="small">{r.items.slice(0, 3).map((o: any) => o.claim).join('; ')}</span> },
                { key: 'status', label: 'Decision', render: (r: any) => { const decided = r.items.find((o: any) => o.status === 'UPHELD' || o.status === 'REJECTED'); return decided ? <StatusStamp status={decided.status} /> : <Stamp tone="info" small>Open</Stamp>; } },
              ]}
            />
          );
        }}
      </Panel>
      <p className="hint">An objection is upheld when the final key changes or drops that question; paid fees for upheld objections are refunded automatically.</p>
    </Section>
  );
}

export function ExpertVersions() {
  const versions = useLoad(() => api('scoring', '/keys'));
  return (
    <Section id="versions" icon="list" title="Published key versions">
      <Panel state={versions} what="Key versions">
        {(d) => (
          <Table
            rows={arr(d, 'keys')}
            empty="No key published yet."
            rowKey={(k: any) => String(k.id)}
            columns={[
              { key: 'shiftId', label: 'Shift', mono: true },
              { key: 'version', label: 'Version', mono: true },
              { key: 'status', label: 'Status', render: (k: any) => <StatusStamp status={k.status} /> },
              { key: 'publishedAt', label: 'Published', mono: true, render: (k: any) => dateTime(k.publishedAt) },
            ]}
          />
        )}
      </Panel>
    </Section>
  );
}
