import { boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique } from 'drizzle-orm/pg-core';
import type { AnswerKeyEntry, NormalisationParams } from '@ph/domain';
export { inbox, outbox } from '@ph/platform/src/tables';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });

/** Who sits the exam, from ApplicationConfirmed: what merit and selection need (tie-break dob, preferences). */
export const candidates = pgTable('candidates', {
  candidateId: text('candidate_id').primaryKey(),
  name: text('name').notNull(),
  dob: text('dob').notNull(),
  deptPrefs: jsonb('dept_prefs').$type<string[]>().notNull(),
  confirmedAt: ts('confirmed_at').notNull(),
});

export type SheetStatus = 'ACTIVE' | 'REVIEW' | 'FLAGGED';

/**
 * Answer sheets as scanning reports them. ACTIVE sheets are scored; REVIEW sheets wait for a
 * human (and block normalisation, C9); FLAGGED sheets (absent with sheet, corrupt, conflict) are
 * never scored. A sheet flagged NEEDS_REVIEW before it was read has no responses yet.
 */
export const sheets = pgTable(
  'sheets',
  {
    sheetId: text('sheet_id').primaryKey(),
    serial: text('serial'),
    candidateId: text('candidate_id').notNull(),
    shiftId: text('shift_id'),
    responses: text('responses'),
    imageKey: text('image_key'),
    sha256: text('sha256'),
    source: text('source').$type<'MACHINE' | 'MANUAL'>(),
    status: text('status').$type<SheetStatus>().notNull(),
    flagReason: text('flag_reason'),
    /** Highest aggregateVersion applied; older events for this sheet are ignored. */
    aggVersion: integer('agg_version').notNull().default(1),
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [index('sheets_shift_status_idx').on(t.shiftId, t.status), index('sheets_candidate_idx').on(t.candidateId)],
);

/**
 * Answer keys are data: every publication is a new numbered version per shift, never an edit.
 * id = `<shiftId>-v<version>`; it is the key version every score and result points at (I5).
 */
export const answerKeys = pgTable(
  'answer_keys',
  {
    id: text('id').primaryKey(),
    shiftId: text('shift_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').$type<'PROVISIONAL' | 'FINAL'>().notNull(),
    entries: jsonb('entries').$type<AnswerKeyEntry[]>().notNull(),
    publishedBy: text('published_by').notNull(),
    publishedAt: ts('published_at').notNull(),
  },
  (t) => [unique('answer_keys_shift_version_uq').on(t.shiftId, t.version)],
);

/**
 * One score per (sheet, key version), enforced by the primary key: rescoring inserts with
 * ON CONFLICT DO NOTHING, so a redelivered chunk or a crashed worker's rerun is a no-op (I4).
 */
export const sheetScores = pgTable(
  'sheet_scores',
  {
    sheetId: text('sheet_id').notNull(),
    keyVersionId: text('key_version_id').notNull(),
    rawQ: integer('raw_q').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    scoredBy: text('scored_by').$type<'CAPTURE' | 'RESCORE'>().notNull(),
    scoredAt: ts('scored_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.keyVersionId] }), index('sheet_scores_key_idx').on(t.keyVersionId)],
);

export type ObjectionStatus = 'AWAITING_PAYMENT' | 'PAID' | 'UPHELD' | 'REJECTED';

/**
 * One objection per candidate per question, filed against the provisional key then in force.
 * Decided once, when a FINAL key for the shift is published (C13).
 */
export const objections = pgTable(
  'objections',
  {
    id: text('id').primaryKey(),
    candidateId: text('candidate_id').notNull(),
    shiftId: text('shift_id').notNull(),
    questionNo: integer('question_no').notNull(),
    claim: text('claim').notNull(),
    keyVersionId: text('key_version_id').notNull(),
    status: text('status').$type<ObjectionStatus>().notNull(),
    orderId: text('order_id'),
    refunded: boolean('refunded').notNull().default(false),
    decidedKeyVersionId: text('decided_key_version_id'),
    createdAt: ts('created_at').notNull(),
    paidAt: ts('paid_at'),
    decidedAt: ts('decided_at'),
  },
  (t) => [unique('objections_candidate_question_uq').on(t.candidateId, t.questionNo), index('objections_shift_status_idx').on(t.shiftId, t.status)],
);

export type RunStatus = 'RUNNING' | 'DONE' | 'STALLED';

/** Rescoring saga: one run per key version, written in the key's transaction. */
export const rescoringRuns = pgTable('rescoring_runs', {
  id: text('id').primaryKey(),
  shiftId: text('shift_id').notNull(),
  keyVersionId: text('key_version_id').notNull(),
  status: text('status').$type<RunStatus>().notNull(),
  totalSheets: integer('total_sheets').notNull(),
  totalChunks: integer('total_chunks').notNull(),
  doneChunks: integer('done_chunks').notNull().default(0),
  createdAt: ts('created_at').notNull(),
  finishedAt: ts('finished_at'),
});

/** The saga's units of work. The BullMQ job carries only (runId, chunkNo); the sheet list lives here. */
export const rescoringChunks = pgTable(
  'rescoring_chunks',
  {
    runId: text('run_id').notNull(),
    chunkNo: integer('chunk_no').notNull(),
    sheetIds: jsonb('sheet_ids').$type<string[]>().notNull(),
    status: text('status').$type<'PENDING' | 'DONE' | 'FAILED'>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    doneAt: ts('done_at'),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] }), index('rescoring_chunks_status_idx').on(t.status)],
);

/**
 * Normalisation versions: the parameters are stored as data (with any fault override that was
 * applied, so a wrong version is visibly wrong) together with the exact scores they were computed
 * from (normalisation_inputs) and a hash of those inputs.
 */
export const normalisations = pgTable('normalisations', {
  version: integer('version').primaryKey(),
  params: jsonb('params').$type<NormalisationParams>().notNull(),
  keyVersionIds: jsonb('key_version_ids').$type<Record<string, string>>().notNull(),
  keyVersions: jsonb('key_versions').$type<Record<string, number>>().notNull(),
  overrides: jsonb('overrides').$type<Record<string, number>>().notNull(),
  inputHash: text('input_hash').notNull(),
  sheetCount: integer('sheet_count').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: ts('created_at').notNull(),
});

export const normalisationInputs = pgTable(
  'normalisation_inputs',
  {
    version: integer('version').notNull(),
    sheetId: text('sheet_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    shiftId: text('shift_id').notNull(),
    keyVersionId: text('key_version_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.version, t.sheetId] })],
);

/** Vacancies per department (controller). Each revision stores the snapshot it used. */
export const vacancies = pgTable('vacancies', {
  departmentId: text('department_id').primaryKey(),
  seats: integer('seats').notNull(),
  updatedAt: ts('updated_at').notNull(),
});

export type RevisionStatus = 'ARMED' | 'DISARMED' | 'PUBLISHED';

/**
 * Result revisions (C8, I6, I7): immutable, numbered, with a reason. ARMED until visibleFrom
 * (re-checked every second), then PUBLISHED; DISARMED if a precondition fails before the minute.
 */
export const revisions = pgTable('revisions', {
  revisionNo: integer('revision_no').primaryKey(),
  reason: text('reason').notNull(),
  visibleFrom: ts('visible_from').notNull(),
  status: text('status').$type<RevisionStatus>().notNull(),
  normalisationVersion: integer('normalisation_version').notNull(),
  keyVersionIds: jsonb('key_version_ids').$type<Record<string, string>>().notNull(),
  keyVersions: jsonb('key_versions').$type<Record<string, number>>().notNull(),
  vacancies: jsonb('vacancies').$type<Record<string, number>>().notNull(),
  meritHash: text('merit_hash').notNull(),
  resultsObjectKey: text('results_object_key').notNull(),
  count: integer('count').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: ts('created_at').notNull(),
  disarmedAt: ts('disarmed_at'),
  disarmReason: text('disarm_reason'),
  publishedAt: ts('published_at'),
});

/** One row per candidate per revision. Written once when the revision is staged; never updated. */
export const results = pgTable(
  'results',
  {
    revisionNo: integer('revision_no').notNull(),
    candidateId: text('candidate_id').notNull(),
    name: text('name').notNull(),
    dob: text('dob').notNull(),
    shiftId: text('shift_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    imageKey: text('image_key').notNull(),
    imageSha256: text('image_sha256').notNull(),
    keyVersionId: text('key_version_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    normalisationVersion: integer('normalisation_version').notNull(),
    rawQ: integer('raw_q').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    normalised: doublePrecision('normalised').notNull(),
    rank: integer('rank').notNull(),
    selection: text('selection'),
  },
  (t) => [primaryKey({ columns: [t.revisionNo, t.candidateId] }), index('results_revision_rank_idx').on(t.revisionNo, t.rank)],
);

/** Attendance per candidate: the highest centre sequence number wins, whatever the arrival order (C15). */
export const attendance = pgTable('attendance', {
  candidateId: text('candidate_id').primaryKey(),
  centreId: text('centre_id').notNull(),
  shiftId: text('shift_id').notNull(),
  centreSeq: integer('centre_seq').notNull(),
  present: boolean('present').notNull(),
});

/** Helpdesk lookups of a candidate's explanation are audited (C16). */
export const helpdeskLookups = pgTable('helpdesk_lookups', {
  id: text('id').primaryKey(),
  staffSub: text('staff_sub').notNull(),
  candidateId: text('candidate_id').notNull(),
  at: ts('at').notNull(),
});
