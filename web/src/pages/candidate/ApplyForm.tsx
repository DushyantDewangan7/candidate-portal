import { useState, type FormEvent } from 'react';
import { api } from '../../api';
import { useAction } from '../../hooks';
import { departments, districts } from '../../reference';
import { Field, Icon, Problem } from '../../ui';

const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/svg+xml'];
const MAX_PHOTO = 1024 * 1024;

export interface Photo {
  base64: string;
  contentType: string;
  name: string;
}

export function readPhoto(file: File): Promise<Photo> {
  return new Promise((resolve, reject) => {
    if (!PHOTO_TYPES.includes(file.type)) return reject(new Error('Use a PNG, JPEG or SVG image.'));
    if (file.size > MAX_PHOTO) return reject(new Error('The photo must be under 1 MB.'));
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      resolve({ base64: s.slice(s.indexOf(',') + 1), contentType: file.type, name: file.name });
    };
    r.onerror = () => reject(r.error ?? new Error('Could not read the file.'));
    r.readAsDataURL(file);
  });
}

/** A plain placeholder portrait for demos, so nobody needs a real photo. */
export function placeholderPhoto(): Photo {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="150"><rect width="120" height="150" fill="#e4ddcc"/><circle cx="60" cy="55" r="28" fill="#4d4940"/><rect x="22" y="95" width="76" height="45" rx="20" fill="#4d4940"/></svg>';
  return { base64: btoa(svg), contentType: 'image/svg+xml', name: 'placeholder.svg' };
}

export function PhotoInput({ id, photo, onPhoto }: { id: string; photo: Photo | null; onPhoto: (p: Photo | null) => void }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="field">
      <label htmlFor={id}>Photo</label>
      <div className="actions">
        {photo && <img className="photo" src={`data:${photo.contentType};base64,${photo.base64}`} alt="Chosen photo" />}
        <div className="stack tight">
          <input
            id={id}
            type="file"
            accept={PHOTO_TYPES.join(',')}
            aria-describedby={`${id}-hint`}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              setErr(null);
              if (!f) return onPhoto(null);
              try {
                onPhoto(await readPhoto(f));
              } catch (x) {
                setErr((x as Error).message);
                onPhoto(null);
              }
            }}
          />
          <button type="button" className="linkish" onClick={() => { setErr(null); onPhoto(placeholderPhoto()); }}>
            Use a placeholder photo (demo)
          </button>
        </div>
      </div>
      <span className="hint" id={`${id}-hint`}>PNG, JPEG or SVG, under 1 MB. It is printed on your admit card.</span>
      {err && <span className="field-error">{err}</span>}
    </div>
  );
}

export function ApplyForm({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState('');
  const [dob, setDob] = useState('');
  const [phone, setPhone] = useState('');
  const [hasWhatsapp, setHasWhatsapp] = useState(true);
  const [dist, setDist] = useState<string[]>(['', '', '']);
  const [dept, setDept] = useState<string[]>(['', '', '']);
  const [groundFloor, setGroundFloor] = useState(false);
  const [scribe, setScribe] = useState(false);
  const [waiver, setWaiver] = useState(false);
  const [photo, setPhoto] = useState<Photo | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const submit = useAction((body: unknown) => api('registration', '/applications', { body }));

  const validate = (): string[] => {
    const p: string[] = [];
    if (name.trim().length < 2) p.push('Enter your full name.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) p.push('Enter your date of birth.');
    if (!/^\d{10}$/.test(phone)) p.push('Enter a 10-digit mobile number.');
    if (dist.some((d) => !d)) p.push('Choose three districts.');
    else if (new Set(dist).size !== 3) p.push('The three districts must be different.');
    const depts = dept.filter(Boolean);
    if (!depts.length) p.push('Choose at least one department.');
    else if (new Set(depts).size !== depts.length) p.push('Each department can be chosen once.');
    if (!photo) p.push('Add a photo.');
    return p;
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const p = validate();
    setProblems(p);
    if (p.length) return;
    const r = await submit.run({
      name: name.trim(),
      dob,
      phone,
      hasWhatsapp,
      districtPrefs: dist,
      deptPrefs: dept.filter(Boolean),
      needsGroundFloor: groundFloor || scribe,
      needsScribe: scribe,
      waiverEligible: waiver,
      photoBase64: photo!.base64,
      photoContentType: photo!.contentType,
    });
    if (r) onDone();
  };

  const setAt = (list: string[], set: (v: string[]) => void, i: number, v: string) => set(list.map((x, j) => (j === i ? v : x)));

  return (
    <form className="form" onSubmit={onSubmit} noValidate aria-describedby="apply-intro">
      <p id="apply-intro" className="small muted">
        You have not applied yet. Fill in every part; you can change only your photo after you submit.
      </p>
      <div className="form-grid">
        <Field label="Full name" htmlFor="a-name">
          <input id="a-name" type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
        </Field>
        <Field label="Date of birth" htmlFor="a-dob">
          <input id="a-dob" type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
        </Field>
        <Field label="Mobile number" htmlFor="a-phone" hint="10 digits, no +91">
          <input id="a-phone" type="tel" className="mono" inputMode="numeric" autoComplete="tel-national" pattern="\d{10}" maxLength={10} value={phone} onChange={(e) => setPhone(e.target.value.replace(/\D/g, ''))} required />
        </Field>
        <fieldset className="plain">
          <legend>WhatsApp on this number?</legend>
          <div className="choice">
            <label className="check">
              <input type="radio" name="wa" checked={hasWhatsapp} onChange={() => setHasWhatsapp(true)} /> Yes
            </label>
            <label className="check">
              <input type="radio" name="wa" checked={!hasWhatsapp} onChange={() => setHasWhatsapp(false)} /> No
            </label>
          </div>
        </fieldset>
      </div>

      <fieldset>
        <legend>Exam district, in order of preference (3 different)</legend>
        <div className="form-grid">
          {[0, 1, 2].map((i) => (
            <Field key={i} label={`Choice ${i + 1}`} htmlFor={`a-dist-${i}`}>
              <select id={`a-dist-${i}`} value={dist[i]} onChange={(e) => setAt(dist, setDist, i, e.target.value)} required>
                <option value="">Choose a district</option>
                {districts.map((d) => (
                  <option key={d.code} value={d.code} disabled={dist.includes(d.code) && dist[i] !== d.code}>
                    {d.name}
                  </option>
                ))}
              </select>
            </Field>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend>Departments you want to join (1 to 3)</legend>
        <div className="form-grid">
          {[0, 1, 2].map((i) => (
            <Field key={i} label={i === 0 ? 'First choice' : `Choice ${i + 1} (optional)`} htmlFor={`a-dept-${i}`}>
              <select id={`a-dept-${i}`} value={dept[i]} onChange={(e) => setAt(dept, setDept, i, e.target.value)} required={i === 0}>
                <option value="">{i === 0 ? 'Choose a department' : 'None'}</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id} disabled={dept.includes(d.id) && dept[i] !== d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </Field>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend>Needs and fee</legend>
        <label className="check">
          <input type="checkbox" checked={groundFloor} onChange={(e) => setGroundFloor(e.target.checked)} /> I need a ground-floor room
        </label>
        <label className="check">
          <input type="checkbox" checked={scribe} onChange={(e) => setScribe(e.target.checked)} /> I need a scribe (you will also be seated on the ground floor)
        </label>
        <label className="check">
          <input type="checkbox" checked={waiver} onChange={(e) => setWaiver(e.target.checked)} /> I am eligible for a fee waiver
        </label>
      </fieldset>

      <PhotoInput id="a-photo" photo={photo} onPhoto={setPhoto} />

      {problems.length > 0 && (
        <div className="problem" role="alert">
          <Icon name="alert" size={18} />
          <div className="problem-body">
            <strong>Please fix these first:</strong>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
      <Problem error={submit.error} what="The application" />
      <div className="actions">
        <button type="submit" className="btn primary" disabled={submit.busy}>
          {submit.busy ? 'Submitting…' : 'Submit application'}
        </button>
      </div>
    </form>
  );
}
