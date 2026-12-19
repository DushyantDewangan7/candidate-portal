import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import './styles.css';
import { homeFor, roleLabel, useSession, type Role } from './api';
import { Boundary, Shell, SideNav, type IconName, type NavGroup } from './ui';
import { LoginPage } from './pages/Login';
import { PublicResultsPage } from './pages/PublicResults';
import { VerifyPage } from './pages/Verify';
import { CandidateOverview } from './pages/candidate/Overview';
import { CandidateResult } from './pages/candidate/Result';
import { ControllerPage } from './pages/staff/Controller';
import { ExpertPage } from './pages/staff/Expert';
import { ReviewPage } from './pages/staff/Review';
import { FinancePage } from './pages/staff/Finance';
import { DepartmentPage } from './pages/staff/Department';
import { HelpdeskPage } from './pages/staff/Helpdesk';
import { OpsPage } from './pages/staff/Ops';
import { InvigilatorPage } from './pages/staff/Invigilator';
import { HubPage } from './pages/staff/Hub';

/** Staff consoles and the roles that may open each (the services enforce the same on every call). */
const staffPages: Array<{ path: string; label: string; icon: IconName; roles: Role[]; element: ReactNode; sections?: Array<[string, string]> }> = [
  {
    path: 'controller',
    label: 'Controller',
    icon: 'grid',
    roles: ['controller', 'ops'],
    element: <ControllerPage />,
    sections: [
      ['overview', 'Overview'],
      ['alloc', 'Allocation'],
      ['cancel', 'Centres and seats'],
      ['cards', 'Admit cards'],
      ['publish', 'Publication'],
      ['norm', 'Normalisation'],
      ['vacancies', 'Vacancies'],
      ['revisions', 'Revisions'],
    ],
  },
  { path: 'expert', label: 'Answer keys', icon: 'key', roles: ['expert', 'controller', 'ops'], element: <ExpertPage />, sections: [['key', 'Current key'], ['objections', 'Objections'], ['versions', 'Key versions']] },
  { path: 'review', label: 'Sheet review', icon: 'scan', roles: ['controller', 'ops'], element: <ReviewPage /> },
  { path: 'hub', label: 'Hub batches', icon: 'upload', roles: ['hub', 'controller', 'ops'], element: <HubPage /> },
  { path: 'finance', label: 'Finance', icon: 'rupee', roles: ['finance', 'ops'], element: <FinancePage />, sections: [['ledger', 'Ledger'], ['orders', 'Orders']] },
  { path: 'department', label: 'Department', icon: 'landmark', roles: ['department'], element: <DepartmentPage /> },
  { path: 'helpdesk', label: 'Helpdesk', icon: 'headset', roles: ['helpdesk', 'controller', 'ops'], element: <HelpdeskPage /> },
  { path: 'invigilator', label: 'Invigilator', icon: 'shield', roles: ['invigilator', 'controller', 'ops'], element: <InvigilatorPage />, sections: [['check', 'Check a card'], ['attendance', 'Attendance']] },
  {
    path: 'ops',
    label: 'Operations',
    icon: 'activity',
    roles: ['ops', 'controller'],
    element: <OpsPage />,
    sections: [
      ['clock', 'System clock'],
      ['alerts', 'Alerts'],
      ['invariants', 'Invariants'],
      ['queues', 'Queues'],
      ['dead-letters', 'Dead letters'],
      ['faults', 'Fault switches'],
      ['trace', 'Trace'],
    ],
  },
];

function Home() {
  const session = useSession();
  return <Navigate to={session ? homeFor(session.role) : '/login'} replace />;
}

function RequireRole({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const session = useSession();
  const location = useLocation();
  if (!session) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (!roles.includes(session.role)) {
    return (
      <main className="page narrow" id="main">
        <div className="card">
          <h1>Not for your role</h1>
          <p>
            You are signed in as {roleLabel[session.role] ?? session.role}. This page is for {roles.map((r) => roleLabel[r]).join(', ')}.
          </p>
          <div className="actions">
            <Link className="btn primary" to={homeFor(session.role)}>
              Go to your page
            </Link>
          </div>
        </div>
      </main>
    );
  }
  return <>{children}</>;
}

const candidateNav: NavGroup[] = [
  {
    items: [
      { to: '/candidate', label: 'Overview', icon: 'home', end: true },
      { to: '/candidate#application', label: 'Application', icon: 'file', end: true },
      { to: '/candidate#fee', label: 'Exam fee', icon: 'rupee', end: true },
      { to: '/candidate#card', label: 'Admit card', icon: 'card', end: true },
      { to: '/candidate#objections', label: 'Objections', icon: 'flag', end: true },
      { to: '/candidate/result', label: 'Result', icon: 'award' },
      { to: '/candidate#messages', label: 'Messages', icon: 'bell', end: true },
    ],
  },
];

function CandidateLayout() {
  return (
    <Shell nav={<SideNav label="Candidate sections" groups={candidateNav} context={{ title: 'Written Exam 2026', sub: 'Candidate portal' }} />}>
      <Boundary>
        <Outlet />
      </Boundary>
    </Shell>
  );
}

function StaffLayout() {
  const session = useSession();
  const { pathname } = useLocation();
  const role = session?.role;
  const mine = staffPages.filter((p) => role && p.roles.includes(role));
  const here = staffPages.find((p) => pathname === `/staff/${p.path}`);
  const groups: NavGroup[] = [
    { label: 'Consoles', items: mine.map((p) => ({ to: `/staff/${p.path}`, label: p.label, icon: p.icon })) },
    ...(here?.sections && mine.includes(here) ? [{ label: 'On this page', sub: true, items: here.sections.map(([id, label]) => ({ to: `/staff/${here.path}#${id}`, label })) }] : []),
  ];
  return (
    <Shell nav={session ? <SideNav label="Staff consoles" groups={groups} context={{ title: role === 'ops' ? 'Operations' : 'Staff console', sub: 'Written Exam 2026' }} /> : undefined}>
      <Boundary>
        <Outlet />
      </Boundary>
    </Shell>
  );
}

function NotFound() {
  return (
    <Shell>
      <main className="page narrow" id="main">
        <div className="card">
          <h1>No such page</h1>
          <p className="muted">The address may be mistyped, or the page has moved.</p>
          <div className="actions">
            <Link className="btn primary" to="/">
              Go to the start
            </Link>
            <Link className="btn" to="/results">
              Look up a result
            </Link>
          </div>
        </div>
      </main>
    </Shell>
  );
}

function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/results" element={<PublicResultsPage />} />
        <Route path="/verify/:token" element={<VerifyPage />} />
        <Route
          path="/candidate"
          element={
            <RequireRole roles={['candidate']}>
              <CandidateLayout />
            </RequireRole>
          }
        >
          <Route index element={<CandidateOverview />} />
          <Route path="result" element={<CandidateResult />} />
        </Route>
        <Route path="/staff" element={<StaffLayout />}>
          <Route index element={<Home />} />
          {staffPages.map((p) => (
            <Route key={p.path} path={p.path} element={<RequireRole roles={p.roles}>{p.element}</RequireRole>} />
          ))}
        </Route>
        <Route path="*" element={<NotFound />} />
      </Routes>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Boundary>
      <App />
    </Boundary>
  </StrictMode>,
);
