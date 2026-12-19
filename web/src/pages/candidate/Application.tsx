import { useState, type FormEvent } from 'react';
import { api, useSession } from '../../api';
import { useAction, useLoad } from '../../hooks';
import { arr, dateTime, pick, yesNo } from '../../fmt';
import { departmentName, districtName } from '../../reference';
import { DL, PageHead, Panel, Problem, Section, StatusStamp } from '../../ui';
import { ApplyForm, PhotoInput, type Photo } from './ApplyForm';
import { useApplication } from './shared';

export function CandidateApplication() {
  const session = useSession();
  const app = useApplication();
  const a: any = app.data;
  const noApplication = app.error?.status === 404;
  return (
    <main id="main" className="page">
      <PageHead
        title="Application"
        meta={noApplication ? 'Fill in the form once. You can pay the exam fee as soon as it is in.' : 'What you submitted, and the photo printed on your admit card.'}
        right={
          !noApplication && (
            <span className="chip">
              <span className="visually-hidden">Application number </span>
              {pick(a, 'candidateId') ?? session?.candidateId ?? '—'}
            </span>
          )
        }
      />
      {noApplication ? (
        <Section title="Apply for the exam" id="application" icon="file">
          <ApplyForm onDone={app.reload} />
        </Section>
      ) : (
        <Section title="Application details" id="application" icon="file" tools={a && <StatusStamp status={pick(a, 'status')} small={false} />}>
          <Panel state={app} what="Your application">
            {(d) => <ApplicationView a={d} onChanged={app.reload} />}
          </Panel>
        </Section>
      )}
    </main>
  );
}

function ApplicationView({ a, onChanged }: { a: any; onChanged: () => void }) {
  const photo = useLoad(() => api('registration', '/applications/me/photo'), [pick(a, 'photoVersion')]);
  const [newPhoto, setNewPhoto] = useState<Photo | null>(null);
  const upload = useAction((p: Photo) => api('registration', '/applications/me/photo', { method: 'PUT', body: { photoBase64: p.base64, photoContentType: p.contentType } }));
  const prefs: string[] = arr(a, 'districtPrefs');
  const depts: string[] = arr(a, 'deptPrefs');
  const needs = [a.needsGroundFloor && 'ground floor', a.needsScribe && 'scribe'].filter(Boolean).join(', ');
  return (
    <div className="grid-main">
      <div>
        <DL
          rows={[
            ['Application', <span className="mono">{pick(a, 'candidateId')}</span>],
            ['Name', pick(a, 'name')],
            ['Date of birth', <span className="tnum">{pick(a, 'dob')}</span>],
            ['Mobile', <span className="tnum">{pick(a, 'phone')}{a.hasWhatsapp ? ', also on WhatsApp' : ''}</span>],
            ['Districts', prefs.length ? prefs.map((d, i) => `${i + 1}. ${districtName(d)}`).join(', ') : '—'],
            ['Departments', depts.length ? depts.map((d) => departmentName(d)).join('; ') : '—'],
            ['Needs', needs || 'None'],
            ['Fee waiver', yesNo(a.waiverEligible)],
            ['Submitted', <span>{dateTime(pick(a, 'submittedAt'))} IST</span>],
          ]}
        />
      </div>
      <div className="box stack">
        <div className="actions" style={{ alignItems: 'flex-end' }}>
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
