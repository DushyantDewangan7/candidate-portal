import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { homeFor, login, register, useSession, type Role } from '../api';
import { useAction } from '../hooks';
import { Brand, Field, Icon, IconTile, Problem, Tricolour } from '../ui';

const demoLogins: Array<{ username: string; role: string; sees: string }> = [
  { username: 'cand000001', role: 'Candidate', sees: 'Own application, fee, admit card, objections, result' },
  { username: 'controller', role: 'Controller of examinations', sees: 'Allocation, centres, admit cards, sheet review, publication' },
  { username: 'finance', role: 'Finance', sees: 'Orders by status, ledger' },
  { username: 'expert', role: 'Subject expert', sees: 'Answer keys, objections' },
  { username: 'helpdesk', role: 'Helpdesk', sees: 'One candidate at a time' },
  { username: 'ops', role: 'Operations', sees: 'Clock, queues, faults, invariants, traces' },
  { username: 'invigilator', role: 'Invigilator', sees: 'Admit card checks, attendance' },
  { username: 'hub-01', role: 'Scanning hub', sees: 'Batch upload status' },
  { username: 'dept-01', role: 'Department', sees: 'Selection changes and deliveries' },
];

/**
 * `canOpen` says whether a role may open a path. A page someone was sent away from is only
 * reopened after sign-in if the new role may see it: after one person signs out, the next
 * person goes to their own home, not to the last person's page.
 */
export function LoginPage({ canOpen }: { canOpen: (role: Role, path: string) => boolean }) {
  const session = useSession();
  const navigate = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from;
  const target = (role: Role) => (from && from !== '/login' && canOpen(role, from) ? from : homeFor(role));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [newUser, setNewUser] = useState('');
  const [newPass, setNewPass] = useState('');
  const [newPass2, setNewPass2] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const [tab, setTab] = useState<'in' | 'up'>('in');
  const signIn = useAction(login);
  const signUp = useAction(register);

  if (session && !signIn.busy && !signUp.busy) return <Navigate to={target(session.role)} replace />;

  const onLogin = async (e: FormEvent) => {
    e.preventDefault();
    const s = await signIn.run(username.trim(), password);
    if (s) navigate(target(s.role), { replace: true });
  };
  const onRegister = async (e: FormEvent) => {
    e.preventDefault();
    if (newPass !== newPass2) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    const s = await signUp.run(newUser.trim(), newPass);
    if (s) navigate('/candidate', { replace: true });
  };

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <div className="login">
        <aside className="login-aside" aria-label="About ParikshaHub">
          <Tricolour />
          <div className="login-brand">
            <Brand />
          </div>
          <div className="login-pitch">
            <h1>Written Exam 2026</h1>
            <p>One portal for the Board's written recruitment exam: apply, pay the fee, download your admit card and see exactly how your marks were worked out.</p>
          </div>
          <ul className="facts">
            <li>
              <IconTile name="file" />
              <div>
                <strong>Apply</strong>
                <span>Fill in one form, pay the fee once, and track every step.</span>
              </div>
            </li>
            <li>
              <IconTile name="card" />
              <div>
                <strong>Admit card</strong>
                <span>Download it here. Invigilators check its QR code at the gate.</span>
              </div>
            </li>
            <li>
              <IconTile name="award" />
              <div>
                <strong>Results</strong>
                <span>Published at a fixed minute, with every revision kept on record.</span>
              </div>
            </li>
          </ul>
          <p className="foot">
            No sign-in needed to <Link to="/results">look up a published result</Link>.
          </p>
        </aside>

        <main id="main" className="login-main">
          <div className="card login-card">
            <div className="stack tight">
              <h2 style={{ fontSize: 22, fontWeight: 700 }}>{tab === 'in' ? 'Sign in' : 'Create a candidate login'}</h2>
              <p className="muted small">Candidates and Board staff use the same sign-in. Your role decides what you see.</p>
            </div>
            <div className="seg" role="tablist" aria-label="Sign in or sign up">
              <button type="button" role="tab" id="tab-in" aria-controls="panel-in" aria-selected={tab === 'in'} onClick={() => setTab('in')}>
                Sign in
              </button>
              <button type="button" role="tab" id="tab-up" aria-controls="panel-up" aria-selected={tab === 'up'} onClick={() => setTab('up')}>
                New candidate
              </button>
            </div>

            <form className="form" onSubmit={onLogin} noValidate id="panel-in" role="tabpanel" aria-labelledby="tab-in" hidden={tab !== 'in'}>
              <Field label="Username" htmlFor="u">
                <input id="u" type="text" className="mono" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
              </Field>
              <Field label="Password" htmlFor="p">
                <input id="p" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </Field>
              <Problem error={signIn.error} what="Sign-in" />
              <button type="submit" className="btn primary" disabled={signIn.busy || !username || !password}>
                {signIn.busy ? 'Signing in…' : 'Sign in'}
              </button>
            </form>

            <form className="form" onSubmit={onRegister} noValidate id="panel-up" role="tabpanel" aria-labelledby="tab-up" hidden={tab !== 'up'}>
              <p className="small muted">Make a login first. You fill in the application form on the next page.</p>
              <Field label="Choose a username" htmlFor="nu" hint="3 to 64 characters">
                <input id="nu" type="text" className="mono" autoComplete="username" minLength={3} maxLength={64} value={newUser} onChange={(e) => setNewUser(e.target.value)} required />
              </Field>
              <Field label="Password" htmlFor="np" hint="At least 6 characters">
                <input id="np" type="password" autoComplete="new-password" minLength={6} value={newPass} onChange={(e) => setNewPass(e.target.value)} required />
              </Field>
              <Field label="Password again" htmlFor="np2">
                <input id="np2" type="password" autoComplete="new-password" value={newPass2} onChange={(e) => setNewPass2(e.target.value)} aria-invalid={mismatch} aria-describedby={mismatch ? 'np2-err' : undefined} required />
              </Field>
              {mismatch && (
                <p className="field-error" id="np2-err">
                  The two passwords are different.
                </p>
              )}
              <Problem error={signUp.error} what="Sign-up" />
              <button type="submit" className="btn primary" disabled={signUp.busy || newUser.trim().length < 3 || newPass.length < 6}>
                {signUp.busy ? 'Creating…' : 'Create candidate login'}
              </button>
            </form>
          </div>

          <section className="card login-card" aria-labelledby="demo-h">
            <div className="sec-head">
              <h2 id="demo-h">Demo logins</h2>
              <span className="small muted">
                Password for all: <span className="chip">demo123</span>
              </span>
            </div>
            <div className="demo-chips">
              {demoLogins.map((d) => (
                <button
                  key={d.username}
                  type="button"
                  className="demo-chip"
                  title={d.sees}
                  aria-pressed={tab === 'in' && username === d.username}
                  onClick={() => {
                    setTab('in');
                    setUsername(d.username);
                    setPassword('demo123');
                    window.setTimeout(() => document.getElementById('u')?.focus(), 0);
                  }}
                  aria-label={`Fill in ${d.username}, ${d.role}: ${d.sees}`}
                >
                  <span className="u">{d.username}</span>
                  <span className="r">{d.role}</span>
                </button>
              ))}
            </div>
            <p className="small muted" style={{ display: 'flex', gap: 8 }}>
              <Icon name="info" size={16} />
              <span>Fictional people and data only. Other hubs are hub-01 to hub-30, other departments dept-01 to dept-40.</span>
            </p>
          </section>
        </main>
      </div>
    </>
  );
}
