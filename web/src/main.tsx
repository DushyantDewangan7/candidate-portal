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
import { CandidateApplication } from './pages/candidate/Application';
import { CandidateFee } from './pages/candidate/Fee';
import { CandidateAdmitCard } from './pages/candidate/AdmitCard';
import { CandidateObjections } from './pages/candidate/Objections';
import { CandidateResult } from './pages/candidate/Result';
import { CandidateMessages } from './pages/candidate/Messages';
import {
  ControllerAdmitCards,
  ControllerAllocation,
  ControllerCentres,
  ControllerNormalisation,
  ControllerOverview,
  ControllerPublication,
  ControllerRevisions,
  ControllerVacancies,
} from './pages/staff/Controller';
import { ExpertKey, ExpertLayout, ExpertObjections, ExpertVersions } from './pages/staff/Expert';
import { ReviewPage } from './pages/staff/Review';
import { FinanceLedger, FinanceOrders } from './pages/staff/Finance';
import { DepartmentPage } from './pages/staff/Department';
import { HelpdeskPage } from './pages/staff/Helpdesk';
import { OpsAlerts, OpsClock, OpsDeadLetters, OpsFaults, OpsInvariants, OpsOverview, OpsQueues, OpsTrace } from './pages/staff/Ops';
import { InvigilatorAttendance, InvigilatorCheck } from './pages/staff/Invigilator';
import { HubPage } from './pages/staff/Hub';

/** One page of a console. `path: ''` is the console's own address (its first page). */
interface SubPage {
  path: string;
  label: string;
  icon?: IconName;
  element: ReactNode;
}

/**
 * Staff consoles and the roles that may open each (the services enforce the same on every call).
 * A console with `pages` gets one route per page and lists them in the sidebar; `layout` wraps them.
 */
interface Console {
  path: string;
  label: string;
  icon: IconName;
  roles: Role[];
  element?: ReactNode;
  layout?: ReactNode;
  pages?: SubPage[];
}

const staffPages: Console[] = [
  {
    path: 'controller',
    label: 'Controller',
    icon: 'grid',
    roles: ['controller', 'ops'],
    pages: [
      { path: '', label: 'Overview', icon: 'home', element: <ControllerOverview /> },
      { path: 'allocation', label: 'Allocation', icon: 'seat', element: <ControllerAllocation /> },
      { path: 'centres', label: 'Centres', icon: 'landmark', element: <ControllerCentres /> },
      { path: 'admit-cards', label: 'Admit cards', icon: 'card', element: <ControllerAdmitCards /> },
      { path: 'publication', label: 'Publication', icon: 'send', element: <ControllerPublication /> },
      { path: 'normalisation', label: 'Normalisation', icon: 'sliders', element: <ControllerNormalisation /> },
      { path: 'vacancies', label: 'Vacancies', icon: 'users', element: <ControllerVacancies /> },
      { path: 'revisions', label: 'Revisions', icon: 'list', element: <ControllerRevisions /> },
    ],
  },
  {
    path: 'expert',
    label: 'Answer keys',
    icon: 'key',
    roles: ['expert', 'controller', 'ops'],
    layout: <ExpertLayout />,
    pages: [
      { path: '', label: 'Current key', icon: 'key', element: <ExpertKey /> },
      { path: 'objections', label: 'Objections', icon: 'flag', element: <ExpertObjections /> },
      { path: 'versions', label: 'Key versions', icon: 'list', element: <ExpertVersions /> },
    ],
  },
  { path: 'review', label: 'Sheet review', icon: 'scan', roles: ['controller', 'ops'], element: <ReviewPage /> },
  { path: 'hub', label: 'Hub batches', icon: 'upload', roles: ['hub', 'controller', 'ops'], element: <HubPage /> },
  {
    path: 'finance',
    label: 'Finance',
    icon: 'rupee',
    roles: ['finance', 'ops'],
    pages: [
      { path: '', label: 'Ledger', icon: 'book', element: <FinanceLedger /> },
      { path: 'orders', label: 'Orders', icon: 'list', element: <FinanceOrders /> },
    ],
  },
  { path: 'department', label: 'Department', icon: 'landmark', roles: ['department'], element: <DepartmentPage /> },
  { path: 'helpdesk', label: 'Helpdesk', icon: 'headset', roles: ['helpdesk', 'controller', 'ops'], element: <HelpdeskPage /> },
  {
    path: 'invigilator',
    label: 'Invigilator',
    icon: 'shield',
    roles: ['invigilator', 'controller', 'ops'],
    pages: [
      { path: '', label: 'Check a card', icon: 'scan', element: <InvigilatorCheck /> },
      { path: 'attendance', label: 'Attendance', icon: 'users', element: <InvigilatorAttendance /> },
    ],
  },
  {
    path: 'ops',
    label: 'Operations',
    icon: 'activity',
    roles: ['ops', 'controller'],
    pages: [
      { path: '', label: 'Overview', icon: 'home', element: <OpsOverview /> },
      { path: 'clock', label: 'Clock', icon: 'clock', element: <OpsClock /> },
      { path: 'queues', label: 'Queues', icon: 'layers', element: <OpsQueues /> },
      { path: 'dead-letters', label: 'Dead letters', icon: 'mail', element: <OpsDeadLetters /> },
      { path: 'faults', label: 'Fault switches', icon: 'toggle', element: <OpsFaults /> },
      { path: 'invariants', label: 'Invariants', icon: 'shield', element: <OpsInvariants /> },
      { path: 'trace', label: 'Trace', icon: 'route', element: <OpsTrace /> },
      { path: 'alerts', label: 'Alerts', icon: 'alert', element: <OpsAlerts /> },
    ],
  },
];

const candidatePages: SubPage[] = [
  { path: '', label: 'Overview', icon: 'home', element: <CandidateOverview /> },
  { path: 'application', label: 'Application', icon: 'file', element: <CandidateApplication /> },
  { path: 'fee', label: 'Exam fee', icon: 'rupee', element: <CandidateFee /> },
  { path: 'admit-card', label: 'Admit card', icon: 'card', element: <CandidateAdmitCard /> },
  { path: 'objections', label: 'Objections', icon: 'flag', element: <CandidateObjections /> },
  { path: 'result', label: 'Result', icon: 'award', element: <CandidateResult /> },
  { path: 'messages', label: 'Messages', icon: 'bell', element: <CandidateMessages /> },
];

const join = (base: string, path: string) => (path ? `${base}/${path}` : base);

function Home() {
  const session = useSession();
  return <Navigate to={session ? homeFor(session.role) : '/login'} replace />;
}

/** Whether `role` may open `path`, from the same role lists the routes below use. */
function canOpen(role: Role, path: string): boolean {
  if (path === '/candidate' || path.startsWith('/candidate/')) return role === 'candidate';
  const m = /^\/staff\/([^/]+)/.exec(path);
  const page = m ? staffPages.find((p) => p.path === m[1]) : undefined;
  return !!page && page.roles.includes(role);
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

const candidateNav: NavGroup[] = [{ items: candidatePages.map((p) => ({ to: join('/candidate', p.path), label: p.label, icon: p.icon, end: p.path === '' })) }];

function CandidateLayout() {
  return (
    <Shell nav={<SideNav label="Candidate pages" groups={candidateNav} context={{ title: 'Written Exam 2026', sub: 'Candidate portal' }} />}>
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
  const here = mine.find((p) => pathname === `/staff/${p.path}` || pathname.startsWith(`/staff/${p.path}/`));
  const groups: NavGroup[] = [
    { label: 'Consoles', items: mine.map((p) => ({ to: `/staff/${p.path}`, label: p.label, icon: p.icon })) },
    ...(here?.pages
      ? [{ label: here.label, sub: true, items: here.pages.map((s) => ({ to: join(`/staff/${here.path}`, s.path), label: s.label, icon: s.icon, end: s.path === '' })) }]
      : []),
  ];
  return (
    <Shell nav={session ? <SideNav label="Staff consoles" groups={groups} context={{ title: role === 'ops' ? 'Operations' : 'Staff console', sub: 'Written Exam 2026' }} /> : undefined}>
      <Boundary>
        <Outlet />
      </Boundary>
    </Shell>
  );
}

/** "Page not found" card, with a way back. */
function NotFoundCard({ back, backLabel }: { back: string; backLabel: string }) {
  return (
    <main className="page narrow" id="main">
      <div className="card">
        <h1>Page not found</h1>
        <p className="muted">The address may be mistyped, or the page has moved.</p>
        <div className="actions">
          <Link className="btn primary" to={back}>
            {backLabel}
          </Link>
          <Link className="btn" to="/results">
            Look up a result
          </Link>
        </div>
      </div>
    </main>
  );
}

/** Unknown address inside a console or the candidate area: keeps the sidebar. */
function NotFoundHere() {
  const session = useSession();
  return <NotFoundCard back={session ? homeFor(session.role) : '/'} backLabel="Back to your overview" />;
}

function NotFound() {
  return (
    <Shell>
      <NotFoundCard back="/" backLabel="Go to the start" />
    </Shell>
  );
}

function subRoutes(pages: SubPage[]) {
  return [
    ...pages.map((s) => (s.path === '' ? <Route key="index" index element={s.element} /> : <Route key={s.path} path={s.path} element={s.element} />)),
    <Route key="*" path="*" element={<NotFoundHere />} />,
  ];
}

function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<LoginPage canOpen={canOpen} />} />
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
          {subRoutes(candidatePages)}
        </Route>
        <Route path="/staff" element={<StaffLayout />}>
          <Route index element={<Home />} />
          {staffPages.map((p) =>
            p.pages ? (
              <Route key={p.path} path={p.path} element={<RequireRole roles={p.roles}>{p.layout ?? <Outlet />}</RequireRole>}>
                {subRoutes(p.pages)}
              </Route>
            ) : (
              <Route key={p.path} path={p.path} element={<RequireRole roles={p.roles}>{p.element}</RequireRole>} />
            ),
          )}
          <Route path="*" element={<NotFoundHere />} />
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
