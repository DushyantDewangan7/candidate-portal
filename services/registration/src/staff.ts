import type { Role } from '@ph/contracts';

/** Demo logins, one per role (password `demo123`). No real people. */
export const DEMO_PASSWORD = 'demo123';

export const staffUsers: Array<{ username: string; role: Role; departmentId?: string; hubId?: string }> = [
  { username: 'controller', role: 'controller' },
  { username: 'finance', role: 'finance' },
  { username: 'expert', role: 'expert' },
  { username: 'helpdesk', role: 'helpdesk' },
  { username: 'ops', role: 'ops' },
  { username: 'invigilator', role: 'invigilator' },
  ...Array.from({ length: 30 }, (_, i) => ({ username: `hub-${String(i + 1).padStart(2, '0')}`, role: 'hub' as Role, hubId: `H${String(i + 1).padStart(2, '0')}` })),
  ...Array.from({ length: 40 }, (_, i) => ({ username: `dept-${String(i + 1).padStart(2, '0')}`, role: 'department' as Role, departmentId: `DEP${String(i + 1).padStart(2, '0')}` })),
];
