import { boolean, integer, jsonb, pgSequence, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
export { inbox, outbox } from '@ph/platform/src/tables';

/** Application numbers for self-registered candidates (A1000000…); seeded ones use C0000001…. */
export const candidateNoSeq = pgSequence('candidate_no_seq', { startWith: 1000000 });

/** Staff and candidate logins. Candidates get a candidateId; staff get a role and maybe a scope. */
export const users = pgTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(),
  candidateId: text('candidate_id').unique(),
  departmentId: text('department_id'),
  hubId: text('hub_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
});

/**
 * One application per candidate. Status SUBMITTED until the fee is paid (FeePaid event) or
 * waived; CONFIRMED exactly once, which emits ApplicationConfirmed.
 */
export const applications = pgTable('applications', {
  candidateId: text('candidate_id').primaryKey(),
  name: text('name').notNull(),
  dob: text('dob').notNull(),
  phone: text('phone').notNull(),
  hasWhatsapp: boolean('has_whatsapp').notNull(),
  districtPrefs: jsonb('district_prefs').$type<string[]>().notNull(),
  deptPrefs: jsonb('dept_prefs').$type<string[]>().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
  waiverEligible: boolean('waiver_eligible').notNull(),
  status: text('status').$type<'SUBMITTED' | 'CONFIRMED'>().notNull(),
  feeMode: text('fee_mode').$type<'PAID' | 'WAIVED'>(),
  photoKey: text('photo_key').notNull(),
  photoVersion: integer('photo_version').notNull(),
  submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'string' }).notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true, mode: 'string' }),
});
