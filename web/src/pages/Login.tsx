import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { homeFor, login, register, useSession } from '../api';
import { useAction } from '../hooks';
import { Field, Masthead, Problem, Section } from '../ui';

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

export function LoginPage() {
  const session = useSession();
  const navigate = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [newUser, setNewUser] = useState('');
  const [newPass, setNewPass] = useState('');
  const [newPass2, setNewPass2] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const signIn = useAction(login);
  const signUp = useAction(register);

  if (session && !signIn.busy && !signUp.busy) return <Navigate to={from && from !== '/login' ? from : homeFor(session.role)} replace />;

  const onLogin = async (e: FormEvent) => {
    e.preventDefault();
    const s = await signIn.run(username.trim(), password);
    if (s) navigate(from && from !== '/login' ? from : homeFor(s.role), { replace: true });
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
      <Masthead subtitle="Written Exam 2026" showUser={false} />
      <main id="main" className="wrap page">
        <div className="page-head">
          <div>
            <h1>Sign in</h1>
            <p className="meta">Candidates and Board staff use the same sign-in. Your role decides what you see.</p>
          </div>
          <p className="small muted">
            No sign-in needed: <Link to="/results">look up a result</Link>
          </p>
        </div>

        <div className="row">
          <Section n={1} title="Sign in" className="col">
            <form className="form" onSubmit={onLogin} noValidate>
              <Field label="Username" htmlFor="u">
                <input id="u" type="text" className="mono" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
              </Field>
              <Field label="Password" htmlFor="p">
                <input id="p" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </Field>
              <Problem error={signIn.error} what="Sign-in" />
              <div className="actions">
                <button type="submit" className="btn primary" disabled={signIn.busy || !username || !password}>
                  {signIn.busy ? 'Signing in…' : 'Sign in'}
                </button>
              </div>
            </form>
          </Section>

          <Section n={2} title="New candidate" className="col">
            <form className="form" onSubmit={onRegister} noValidate>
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
              <div className="actions">
                <button type="submit" className="btn" disabled={signUp.busy || newUser.trim().length < 3 || newPass.length < 6}>
                  {signUp.busy ? 'Creating…' : 'Create candidate login'}
                </button>
              </div>
            </form>
          </Section>
        </div>

        <Section n={3} title="Demo logins" tools={<span className="small muted">Password for all: <span className="mono">demo123</span></span>}>
          <div className="tbl-wrap">
            <table className="t" style={{ minWidth: 560 }}>
              <thead>
                <tr>
                  <th scope="col">Username</th>
                  <th scope="col">Role</th>
                  <th scope="col">Sees</th>
                  <th scope="col">
                    <span className="visually-hidden">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {demoLogins.map((d) => (
                  <tr key={d.username}>
                    <th scope="row" className="mono">
                      {d.username}
                    </th>
                    <td>{d.role}</td>
                    <td className="muted">{d.sees}</td>
                    <td className="right">
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setUsername(d.username);
                          setPassword('demo123');
                          document.getElementById('u')?.focus();
                        }}
                        aria-label={`Fill in ${d.username}`}
                      >
                        Use
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small muted">Fictional people and data only. Other hubs are hub-01 to hub-30, other departments dept-01 to dept-40.</p>
        </Section>
      </main>
    </>
  );
}
