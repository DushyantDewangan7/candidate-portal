import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import './styles.css';
import { homeFor, roleLabel, useSession, type Role } from './api';
import { Boundary, Masthead, Tabs } from './ui';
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
const staffPages: Array<{ path: string; label: string; roles: Role[]; element: ReactNode }> = [
  { path: 'controller', label: 'Controller', roles: ['controller', 'ops'], element: <ControllerPage /> },
  { path: 'expert', label: 'Answer keys', roles: ['expert', 'controller', 'ops'], element: <ExpertPage /> },
  { path: 'review', label: 'Sheet review', roles: ['controller', 'ops'], element: <ReviewPage /> },
  { path: 'hub', label: 'Hub batches', roles: ['hub', 'controller', 'ops'], element: <HubPage /> },
  { path: 'finance', label: 'Finance', roles: ['finance', 'ops'], element: <FinancePage /> },
  { path: 'department', label: 'Department', roles: ['department'], element: <DepartmentPage /> },
  { path: 'helpdesk', label: 'Helpdesk', roles: ['helpdesk', 'controller', 'ops'], element: <HelpdeskPage /> },
  { path: 'invigilator', label: 'Invigilator', roles: ['invigilator', 'controller', 'ops'], element: <InvigilatorPage /> },
  { path: 'ops', label: 'Operations', roles: ['ops', 'controller'], element: <OpsPage /> },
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
      <main className="wrap page" id="main">
        <h1>Not for your role</h1>
        <p>
          You are signed in as {roleLabel[session.role] ?? session.role}. This page is for {roles.map((r) => roleLabel[r]).join(', ')}.
        </p>
        <p>
          <Link to={homeFor(session.role)}>Go to your page</Link>
        </p>
      </main>
    );
  }
  return <>{children}</>;
}

function CandidateLayout() {
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <Masthead subtitle="Written Exam 2026" />
      <Tabs
        label="Candidate sections"
        items={[
          { to: '/candidate', label: 'Overview', end: true },
          { to: '/candidate#application', label: 'Application', end: true },
          { to: '/candidate#fee', label: 'Exam fee', end: true },
          { to: '/candidate#card', label: 'Admit card', end: true },
          { to: '/candidate#objections', label: 'Objections', end: true },
          { to: '/candidate/result', label: 'Result' },
          { to: '/candidate#messages', label: 'Messages', end: true },
        ]}
      />
      <Boundary>
        <Outlet />
      </Boundary>
    </>
  );
}

function StaffLayout() {
  const session = useSession();
  const role = session?.role;
  const mine = staffPages.filter((p) => role && p.roles.includes(role));
  const wide = useLocation().pathname.endsWith('/ops');
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <Masthead subtitle={role === 'ops' ? 'Operations' : 'Staff console'} wide={wide} />
      {mine.length > 1 && <Tabs label="Staff consoles" wide={wide} items={mine.map((p) => ({ to: `/staff/${p.path}`, label: p.label }))} />}
      <Boundary>
        <Outlet />
      </Boundary>
    </>
  );
}

function NotFound() {
  return (
    <>
      <Masthead subtitle="Page not found" />
      <main className="wrap page" id="main">
        <h1>No such page</h1>
        <p>
          <Link to="/">Go to the start</Link> · <Link to="/results">Look up a result</Link>
        </p>
      </main>
    </>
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
