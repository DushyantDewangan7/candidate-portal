export * from './events';
export * from './subscriptions';
export * from './upcasters';
export * from './reference';

export interface EventEnvelope<P = unknown> {
  /** Unique per event; the dedupe key for every consumer. */
  id: string;
  type: import('./events').EventType;
  version: number;
  occurredAt: string;
  producer: import('./subscriptions').ServiceName;
  aggregateId: string;
  /** Monotonic per aggregate; consumers ignore anything older than what they have applied. */
  aggregateVersion: number;
  traceId: string;
  causationId?: string | null;
  payload: P;
}

export const roles = ['candidate', 'controller', 'finance', 'expert', 'hub', 'department', 'helpdesk', 'ops', 'invigilator'] as const;
export type Role = (typeof roles)[number];

/** Job queues (work for workers). Event queues are `ev.<service>`. */
export const queues = {
  allocationRun: 'allocation.run',
  admitCardUrgent: 'admit-card.urgent',
  admitCardBulk: 'admit-card.bulk',
  scanRead: 'scan.read',
  scoringChunk: 'scoring.chunk',
  notifySms: 'notify.sms',
  notifyWhatsapp: 'notify.whatsapp',
  webhookDept: 'webhook.dept',
  paymentsReconcile: 'payments.reconcile',
} as const;

export const eventQueue = (service: import('./subscriptions').ServiceName) => `ev.${service}`;

export const buckets = { photos: 'photos', sheets: 'sheets', admitCards: 'admit-cards', results: 'results' } as const;
