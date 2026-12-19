import { z } from 'zod';

/**
 * Every event type and every version it has ever had. Producers validate before writing the
 * outbox row; consumers validate after upcasting. Within a major version changes are additive
 * only, so an older consumer can read a newer event by ignoring fields it does not know.
 */

const iso = z.string().min(10);
const id = z.string().min(1);

export const ApplicationConfirmedV1 = z.object({
  candidateId: id,
  name: z.string(),
  dob: z.string(),
  phone: z.string(),
  hasWhatsapp: z.boolean(),
  submittedAt: iso,
  districtPrefs: z.array(z.string()).length(3),
  deptPrefs: z.array(z.string()),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  photoKey: z.string(),
  photoVersion: z.number().int(),
  feeMode: z.enum(['PAID', 'WAIVED']),
});

export const PhotoUpdatedV1 = z.object({ candidateId: id, photoKey: z.string(), photoVersion: z.number().int() });

export const FeePaidV1 = z.object({ candidateId: id, orderId: id, amountPaise: z.number().int(), gatewayTxnId: id });

export const ObjectionFeePaidV1 = z.object({ objectionId: id, candidateId: id, orderId: id });

export const RefundIssuedV1 = z.object({ objectionId: id, candidateId: id, refundId: id, amountPaise: z.number().int() });

export const SeatAssignedV1 = z.object({
  candidateId: id,
  centreId: id,
  centreName: z.string(),
  district: z.string(),
  shiftId: id,
  seatNo: z.number().int(),
  room: z.string(),
  groundFloor: z.boolean(),
  scribe: z.boolean(),
  assignmentVersion: z.number().int(),
  runId: id,
  reason: z.enum(['ALLOCATION', 'CENTRE_CANCELLED']),
});

export const AllocationRunCompletedV1 = z.object({
  runId: id,
  kind: z.enum(['FULL', 'CENTRE_CANCELLED']),
  inputHash: z.string(),
  outputHash: z.string(),
  assigned: z.number().int(),
});

export const AttendanceRecordedV1 = z.object({
  centreId: id,
  shiftId: id,
  centreSeq: z.number().int(),
  records: z.array(z.object({ candidateId: id, present: z.boolean() })),
});

export const AdmitCardIssuedV1 = z.object({
  candidateId: id,
  cardId: id,
  version: z.number().int(),
  pdfKey: z.string(),
  centreId: id,
  centreName: z.string(),
  shiftId: id,
  seatNo: z.number().int(),
  room: z.string(),
  maskedName: z.string(),
  issuedAt: iso,
});

/**
 * v2 (scenario 17): the card says when to report. Additive: every v1 field is still present, so a
 * consumer that only knows v1 keeps working, and a v2 consumer upcasts a v1 event by deriving
 * `reportingTime` from the shift.
 */
export const AdmitCardIssuedV2 = AdmitCardIssuedV1.extend({ reportingTime: z.string() });

export const AdmitCardRevokedV1 = z.object({ candidateId: id, cardId: id, version: z.number().int(), reason: z.string() });

export const AdmitCardRunProgressV1 = z.object({ runId: id, total: z.number().int(), done: z.number().int() });

export const SheetCapturedV1 = z.object({
  sheetId: id,
  serial: id,
  candidateId: id,
  shiftId: id,
  responses: z.string(),
  imageKey: z.string(),
  sha256: z.string(),
  source: z.enum(['MACHINE', 'MANUAL']),
});

export const SheetFlaggedV1 = z.object({
  sheetId: id,
  candidateId: id,
  reason: z.enum(['ABSENT_WITH_SHEET', 'CONFLICT', 'CORRUPT', 'NEEDS_REVIEW']),
});

export const ObjectionsDecidedV1 = z.object({
  decisions: z.array(z.object({ objectionId: id, candidateId: id, upheld: z.boolean() })),
});

export const ResultRevisionStagedV1 = z.object({
  revisionNo: z.number().int(),
  visibleFrom: iso,
  reason: z.string(),
  normalisationVersion: z.number().int(),
  keyVersions: z.record(z.string(), z.number().int()),
  meritHash: z.string(),
  resultsObjectKey: z.string(),
  count: z.number().int(),
});

export const ResultRevisionDisarmedV1 = z.object({ revisionNo: z.number().int(), reason: z.string() });

export const SelectionChangedV1 = z.object({
  revisionNo: z.number().int(),
  departmentId: id,
  changes: z.array(z.object({ candidateId: id, from: z.string().nullable(), to: z.string().nullable() })),
});

export const schemas = {
  ApplicationConfirmed: { 1: ApplicationConfirmedV1 },
  PhotoUpdated: { 1: PhotoUpdatedV1 },
  FeePaid: { 1: FeePaidV1 },
  ObjectionFeePaid: { 1: ObjectionFeePaidV1 },
  RefundIssued: { 1: RefundIssuedV1 },
  SeatAssigned: { 1: SeatAssignedV1 },
  AllocationRunCompleted: { 1: AllocationRunCompletedV1 },
  AttendanceRecorded: { 1: AttendanceRecordedV1 },
  AdmitCardIssued: { 1: AdmitCardIssuedV1, 2: AdmitCardIssuedV2 },
  AdmitCardRevoked: { 1: AdmitCardRevokedV1 },
  AdmitCardRunProgress: { 1: AdmitCardRunProgressV1 },
  SheetCaptured: { 1: SheetCapturedV1 },
  SheetFlagged: { 1: SheetFlaggedV1 },
  ObjectionsDecided: { 1: ObjectionsDecidedV1 },
  ResultRevisionStaged: { 1: ResultRevisionStagedV1 },
  ResultRevisionDisarmed: { 1: ResultRevisionDisarmedV1 },
  SelectionChanged: { 1: SelectionChangedV1 },
} as const;

export type EventType = keyof typeof schemas;
export const eventTypes = Object.keys(schemas) as EventType[];

/** The newest version of each event type that this codebase knows. */
export function latestVersion(type: EventType): number {
  return Math.max(...Object.keys(schemas[type]).map(Number));
}

export type Payload<T extends EventType> = z.infer<(typeof schemas)[T][1]>;

export type ApplicationConfirmed = z.infer<typeof ApplicationConfirmedV1>;
export type PhotoUpdated = z.infer<typeof PhotoUpdatedV1>;
export type FeePaid = z.infer<typeof FeePaidV1>;
export type ObjectionFeePaid = z.infer<typeof ObjectionFeePaidV1>;
export type RefundIssued = z.infer<typeof RefundIssuedV1>;
export type SeatAssigned = z.infer<typeof SeatAssignedV1>;
export type AllocationRunCompleted = z.infer<typeof AllocationRunCompletedV1>;
export type AttendanceRecorded = z.infer<typeof AttendanceRecordedV1>;
export type AdmitCardIssued = z.infer<typeof AdmitCardIssuedV1>;
export type AdmitCardIssuedV2T = z.infer<typeof AdmitCardIssuedV2>;
export type AdmitCardRevoked = z.infer<typeof AdmitCardRevokedV1>;
export type AdmitCardRunProgress = z.infer<typeof AdmitCardRunProgressV1>;
export type SheetCaptured = z.infer<typeof SheetCapturedV1>;
export type SheetFlagged = z.infer<typeof SheetFlaggedV1>;
export type ObjectionsDecided = z.infer<typeof ObjectionsDecidedV1>;
export type ResultRevisionStaged = z.infer<typeof ResultRevisionStagedV1>;
export type ResultRevisionDisarmed = z.infer<typeof ResultRevisionDisarmedV1>;
export type SelectionChanged = z.infer<typeof SelectionChangedV1>;

/**
 * One line of a staged result file (`results/rev-<n>.jsonl` in object storage). Scoring writes
 * it; public-query loads it. Large result sets travel by reference (claim check), not inside
 * the ResultRevisionStaged event.
 */
export const ResultRowV1 = z.object({
  candidateId: id,
  name: z.string(),
  dob: z.string(),
  shiftId: id,
  sheetId: id,
  imageKey: z.string(),
  imageSha256: z.string(),
  keyVersion: z.number().int(),
  normalisationVersion: z.number().int(),
  rawQ: z.number().int(),
  correct: z.number().int(),
  wrong: z.number().int(),
  blank: z.number().int(),
  dropped: z.number().int(),
  normalised: z.number(),
  rank: z.number().int(),
  selection: z.string().nullable(),
});
export type ResultRow = z.infer<typeof ResultRowV1>;
