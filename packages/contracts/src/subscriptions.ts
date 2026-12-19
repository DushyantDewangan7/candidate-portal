import type { EventType } from './events';

export const serviceNames = [
  'registration',
  'payments',
  'exam-ops',
  'admit-cards',
  'scanning',
  'scoring',
  'notifications',
  'public-query',
] as const;
export type ServiceName = (typeof serviceNames)[number];

/**
 * Who hears what. The outbox relay copies each event into `ev.<service>` for every service listed
 * here. Adding a consumer is one line plus a back-fill from the producer's feed
 * (`GET /internal/feed`).
 */
export const subscriptions: Record<EventType, ServiceName[]> = {
  ApplicationConfirmed: ['exam-ops', 'admit-cards', 'scoring', 'notifications'],
  PhotoUpdated: ['admit-cards'],
  FeePaid: ['registration'],
  ObjectionFeePaid: ['scoring'],
  RefundIssued: ['scoring'],
  SeatAssigned: ['admit-cards'],
  AllocationRunCompleted: [],
  AttendanceRecorded: ['scanning', 'scoring'],
  AdmitCardIssued: ['public-query', 'notifications'],
  AdmitCardRevoked: ['public-query'],
  AdmitCardRunProgress: ['public-query'],
  SheetCaptured: ['scoring'],
  SheetFlagged: ['scoring'],
  ObjectionsDecided: ['payments'],
  ResultRevisionStaged: ['public-query', 'notifications'],
  ResultRevisionDisarmed: ['public-query', 'notifications'],
  SelectionChanged: ['notifications'],
};

/** Database name for each service (one Postgres database and login per service). */
export const databaseOf: Record<ServiceName, string> = {
  registration: 'registration',
  payments: 'payments',
  'exam-ops': 'examops',
  'admit-cards': 'admitcards',
  scanning: 'scanning',
  scoring: 'scoring',
  notifications: 'notifications',
  'public-query': 'publicquery',
};

export const portOf: Record<ServiceName | 'ops', number> = {
  registration: 4001,
  payments: 4002,
  'exam-ops': 4003,
  'admit-cards': 4004,
  scanning: 4005,
  scoring: 4006,
  notifications: 4007,
  'public-query': 4008,
  ops: 4009,
};

export const simulatorPorts = {
  'payment-gateway': 4101,
  sms: 4102,
  whatsapp: 4103,
  department: 4104,
  hub: 4105,
} as const;

/** Which service writes each event (the only service allowed to). */
export const producers: Record<EventType, ServiceName> = {
  ApplicationConfirmed: 'registration',
  PhotoUpdated: 'registration',
  FeePaid: 'payments',
  ObjectionFeePaid: 'payments',
  RefundIssued: 'payments',
  SeatAssigned: 'exam-ops',
  AllocationRunCompleted: 'exam-ops',
  AttendanceRecorded: 'exam-ops',
  AdmitCardIssued: 'admit-cards',
  AdmitCardRevoked: 'admit-cards',
  AdmitCardRunProgress: 'admit-cards',
  SheetCaptured: 'scanning',
  SheetFlagged: 'scanning',
  ObjectionsDecided: 'scoring',
  ResultRevisionStaged: 'scoring',
  ResultRevisionDisarmed: 'scoring',
  SelectionChanged: 'scoring',
};
