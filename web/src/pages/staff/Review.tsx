import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { useAction, usePoll } from '../../hooks';
import { arr, dateTime, humanize, num, pick, shortHash } from '../../fmt';
import { QUESTIONS } from '../../reference';
import { DL, Field, Kpis, Panel, Problem, Section, Stamp, Updated } from '../../ui';
import { AnswerGrid, formatResponses, parseResponses } from './answers';

/** Manual review (scanning): UNREADABLE sheets need typing in; CONFLICT sheets had a second, different image. */
export function ReviewPage() {
  const stats = usePoll(() => api('scanning', '/review/stats'), 10000);
  const queue = usePoll(() => api('scanning', '/review', { query: { limit: 20 } }), 15000);
  const tasks: any[] = arr(queue.data, 'tasks');
  const [selected, setSelected] = useState<string | null>(null);
  const task = tasks.find((t) => t.sheetId === selected) ?? tasks[0];
  const sheetId: string = task?.sheetId ?? '';

  const [text, setText] = useState('');
  const [candidateId, setCandidateId] = useState('');
  const [shiftId, setShiftId] = useState('');
  useEffect(() => {
    setText('');
    setCandidateId(task?.candidateId ?? '');
    setShiftId(task?.shiftId ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheetId]);
  const parsed = useMemo(() => parseResponses(text), [text]);
  const submit = useAction((id: string, body: Record<string, string>) => api('scanning', `/review/${encodeURIComponent(id)}`, { body }));

  const onSubmit = async () => {
    if (!sheetId || parsed.errors.length) return;
    const body: Record<string, string> = { responses: parsed.items.join('') };
    if (candidateId.trim()) body.candidateId = candidateId.trim();
    if (shiftId.trim()) body.shiftId = shiftId.trim();
    const r = await submit.run(sheetId, body);
    if (r !== undefined) {
      setSelected(null);
      queue.reload();
      stats.reload();
    }
  };

  const st: any = stats.data;
  const conflicts: any[] = arr(task, 'conflictingImages');

  return (
    <main id="main" className="page">
      <div className="page-head">
        <div>
          <h1>Manual sheet review</h1>
          <p className="meta">Sheets the reader could not read, or that arrived twice with different images. Type what the candidate marked; scoring picks it up at once.</p>
        </div>
        <Updated at={queue.at} />
      </div>

      <Panel state={stats} what="Review figures">
        {() => (
          <Kpis
            items={[
              { label: 'Waiting', value: num(st?.open), tone: Number(st?.open) === 0 ? 'ok' : undefined, icon: 'clock', sub: 'Sheets to type in' },
              { label: 'Done', value: num(st?.done), icon: 'check', sub: 'Reviewed and scored' },
              { label: 'Unreadable, open', value: num(pick(st, 'byKind.UNREADABLE.open')), icon: 'scan' },
              { label: 'Conflicting image, open', value: num(pick(st, 'byKind.CONFLICT.open')), icon: 'alert' },
            ]}
          />
        )}
      </Panel>

      <Panel state={queue} what="The review queue">
        {() =>
          !task ? (
            <p className="note ok">Nothing to review. New sheets appear here by themselves.</p>
          ) : (
            <div className="grid-main">
              <Section icon="scan" title={<>Sheet <span className="chip">{task.serial ?? sheetId}</span></>} tools={<Stamp tone="warn">{task.kind === 'CONFLICT' ? 'Two different images' : 'Unreadable'}</Stamp>}>
                <DL
                  rows={[
                    ['Reason', humanize(task.flagReason ?? task.kind)],
                    ['Candidate', <span className="mono">{task.candidateId ?? 'not read'}</span>],
                    ['Shift', <span className="mono">{task.shiftId ?? 'not read'}</span>],
                    ['Batch', <span className="mono">{task.batchId ?? '—'}</span>],
                    ['Image', <span className="mono">sha256 {shortHash(task.sha256)}</span>],
                    ['Flagged', <span className="mono">{dateTime(task.createdAt)}</span>],
                  ]}
                />
                {task.imageUrl ? <img className="sheet-img" src={task.imageUrl} alt={`Scanned answer sheet ${task.serial ?? sheetId}`} /> : <p className="small muted">No image link for this sheet.</p>}
                {conflicts.map((c, i) => (
                  <div key={i} className="stack tight">
                    <span className="caps">
                      Second image, batch <span className="mono">{c.batchId}</span>, sha256 <span className="mono">{shortHash(c.sha256)}</span>
                    </span>
                    <img className="sheet-img" src={c.url} alt={`Conflicting image ${i + 1} of sheet ${task.serial ?? sheetId}`} />
                  </div>
                ))}
              </Section>

              <Section icon="file" title="Responses">
                <div className="form-grid">
                  <Field label="Candidate id" htmlFor="rv-cand" hint="Only if the reader could not read it">
                    <input id="rv-cand" type="text" className="mono" value={candidateId} onChange={(e) => setCandidateId(e.target.value)} />
                  </Field>
                  <Field label="Shift" htmlFor="rv-shift">
                    <input id="rv-shift" type="text" className="mono" value={shiftId} onChange={(e) => setShiftId(e.target.value)} placeholder="S1" />
                  </Field>
                </div>
                <Field label={`What is marked, 1 to ${QUESTIONS}`} htmlFor="resp" hint="A–D as marked; - for blank; * for several marks on one question. Spaces and line breaks are ignored.">
                  <textarea id="resp" className="mono" rows={16} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} aria-describedby="resp-status" placeholder={'A B - D A B C * A B\n…'} />
                </Field>
                <p id="resp-status" className={parsed.errors.length ? 'field-error' : 'ok-text small'} aria-live="polite">
                  {parsed.errors.length ? parsed.errors.join(' ') : `${QUESTIONS} of ${QUESTIONS} responses.`}
                </p>
                <div className="actions tight">
                  <button type="button" className="btn sm" onClick={() => setText(formatResponses('-'.repeat(QUESTIONS)))}>
                    Start from all blank
                  </button>
                </div>
                <Problem error={submit.error} what="The review" />
                <div className="actions">
                  <button type="button" className="btn primary" disabled={!!parsed.errors.length || submit.busy} onClick={onSubmit}>
                    {submit.busy ? 'Saving…' : 'Submit and take the next sheet'}
                  </button>
                </div>
                {parsed.tokens.length > 0 && <AnswerGrid tokens={parsed.items} bad={parsed.bad} label="Parsed responses" />}
              </Section>
            </div>
          )
        }
      </Panel>

      {tasks.length > 1 && (
        <Section icon="list" title="Waiting" tools={<span className="small muted">{tasks.length} of {num(pick(queue.data, 'open'))} shown</span>}>
          <ul className="ruled">
            {tasks.map((t) => (
              <li key={t.taskId ?? t.sheetId} className="actions" style={{ justifyContent: 'space-between' }}>
                <span>
                  <span className="mono">{t.serial ?? t.sheetId}</span> <span className="muted small">{humanize(t.kind)}, {dateTime(t.createdAt)}</span>
                </span>
                <button type="button" className="btn sm" aria-pressed={t.sheetId === sheetId} onClick={() => setSelected(t.sheetId)}>
                  {t.sheetId === sheetId ? 'Open now' : 'Open'}
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </main>
  );
}
