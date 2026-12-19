// Generates docs/events.md from the contracts package: run `npx tsx tools/docs/gen-events.ts`.
import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { producers, queues, schemas, subscriptions, upcasters, type EventType } from '@ph/contracts';

const descriptions: Record<EventType, string> = {
  ApplicationConfirmed: 'An application is complete: fee paid or waived. Carries everything allocation, admit cards, scoring and notifications need about the candidate.',
  PhotoUpdated: 'A confirmed candidate uploaded a new photo. Only that candidate\'s admit card is reissued.',
  FeePaid: 'The exam fee is settled (confirmed by a gateway status query). At most one per candidate.',
  ObjectionFeePaid: 'The ₹100 fee for one objection is settled.',
  RefundIssued: 'An upheld objection was refunded (exactly once per objection).',
  SeatAssigned: 'A candidate\'s seat changed (first allocation or a move after a centre cancellation). Not emitted when a re-run leaves the seat unchanged.',
  AllocationRunCompleted: 'An allocation run finished, with the hashes of its input and output (determinism proof).',
  AttendanceRecorded: 'A centre\'s attendance for a shift was accepted (highest centre sequence wins).',
  AdmitCardIssued: 'A new admit card version exists. v2 adds the reporting time.',
  AdmitCardRevoked: 'An admit card version is no longer valid (replaced or withdrawn).',
  AdmitCardRunProgress: 'Progress of a bulk admit-card run, for status pages.',
  SheetCaptured: 'An answer sheet was read (by machine or by a person) and is ready to score.',
  SheetFlagged: 'A sheet must not be scored as-is: needs review, corrupt, conflicting image, or the candidate was marked absent.',
  ObjectionsDecided: 'Verdicts for paid objections once the final key is published.',
  ResultRevisionStaged: 'A result revision is staged and armed to become visible at visibleFrom. The results themselves are in object storage (claim check).',
  ResultRevisionDisarmed: 'A staged revision failed its re-check before its minute and must not be shown.',
  SelectionChanged: 'A revision changed selections for one department (sent to that department, signed).',
};

const queueRules: Array<[string, string, string, string]> = [
  ['ev.<service>', 'outbox relay of the producer → that service\'s event consumer', '5 attempts, exponential back-off from 1 s; then kept in the failed set (dead letters) and alerted', 'one queue per consuming service; job id = event id'],
  [queues.allocationRun, 'exam-ops → allocation-worker', '3 attempts', 'concurrency 1 + Postgres advisory lock'],
  [queues.admitCardUrgent, 'admit-cards → admit-card-worker', '5 attempts, exponential', 'own worker slots: reissues never wait behind bulk'],
  [queues.admitCardBulk, 'admit-cards → admit-card-worker', '5 attempts, exponential', '200 candidates per job'],
  [queues.scanRead, 'scanning → scan-worker', '3 attempts, then quarantined as corrupt + alert', 'one sheet per job'],
  [queues.scoringChunk, 'scoring → scoring-worker', '5 attempts; exhausted → rescoring run STALLED, publication blocked', '1,000 sheets per job'],
  [queues.notifySms, 'notifications → sms-worker', 'retries with back-off on vendor 429/5xx', 'global limiter: 100 messages/s'],
  [queues.notifyWhatsapp, 'notifications → whatsapp-worker', 'retries with back-off', 'configurable limiter'],
  [queues.webhookDept, 'notifications → webhook-worker', 'back-off 1 min doubling to 1 h, for 7 days', 'one delivery in flight per department (strict order)'],
  [queues.paymentsReconcile, 'payments → payments-worker', 'repeatable every 60 s + on each callback', 'status query is the source of truth'],
];

function fieldsTable(schema: z.ZodType): string {
  const js = z.toJSONSchema(schema) as any;
  const req = new Set<string>(js.required ?? []);
  const rows = Object.entries(js.properties ?? {}).map(([k, v]: [string, any]) => {
    const t = v.type === 'array' ? `${v.items?.type ?? 'object'}[]` : v.enum ? v.enum.map((e: string) => `'${e}'`).join(' \\| ') : Array.isArray(v.type) ? v.type.join(' \\| ') : v.anyOf ? v.anyOf.map((a: any) => a.type).join(' \\| ') : (v.type ?? 'object');
    return `| \`${k}\` | ${t} | ${req.has(k) ? 'yes' : 'no'} |`;
  });
  return ['| Field | Type | Required |', '|---|---|---|', ...rows].join('\n');
}

let md = `# Events and queues

_Generated from \`packages/contracts\` by \`npx tsx tools/docs/gen-events.ts\`. Do not edit by hand._

## How events travel

1. A service changes its state and, **in the same Postgres transaction**, writes the event to its \`outbox\` table (\`appendEvent\`). If the transaction rolls back, the event never existed.
2. The service's outbox relay picks unpublished rows (\`FOR UPDATE SKIP LOCKED\`) and adds one BullMQ job per subscribing service to \`ev.<service>\`, with **job id = event id**, then marks the rows published. A crash between the two re-publishes; the job id and the consumer's inbox absorb the duplicate.
3. A consumer applies each event in one transaction that first inserts the event id into its \`inbox\` table; if the id is already there the event is skipped. A crash mid-handler rolls both back and BullMQ redelivers.
4. Out-of-order delivery: events carry \`aggregateVersion\`; handlers ignore anything older than what they hold.
5. History: outbox rows are never deleted. \`GET /internal/feed?after=<seq>&types=…\` on each producer serves them, which is how read models are rebuilt and new subscribers back-fill.

## Envelope

| Field | Meaning |
|---|---|
| \`id\` | uuid, unique per event; the dedupe key |
| \`type\`, \`version\` | event type and schema version |
| \`occurredAt\` | system clock time (ISO) |
| \`producer\` | the only service allowed to write this type |
| \`aggregateId\`, \`aggregateVersion\` | what the event is about, and a per-aggregate version for ordering |
| \`traceId\` | the trace of the request or job that caused it (follow it in ops → Trace) |
| \`causationId\` | id of the event that caused this one, if any |
| \`payload\` | the body, below |

## Versioning rules

- Every version of every event has a schema in \`packages/contracts/src/events.ts\`. Within a major version, changes are **additive only**.
- A consumer declares the version it understands. Older events are walked up the upcaster chain (\`upcasters.ts\`); newer events are read with the older schema, which drops fields it does not know (tolerant reader).
- A breaking change is published in both shapes during the migration window (expand → migrate consumers → contract).
- Example (scenario 17): \`AdmitCardIssued\` v2 adds \`reportingTime\`. admit-cards publishes v2 (or v1 with \`ADMIT_CARD_EVENT_VERSION=1\`); public-query still reads it as v1, notifications reads it as v2 and upcasts v1 events.

## Catalogue
`;

for (const type of Object.keys(schemas) as EventType[]) {
  const versions = Object.keys(schemas[type]).map(Number);
  md += `\n### ${type}\n\n${descriptions[type]}\n\n- **Producer:** ${producers[type]}\n- **Consumers:** ${subscriptions[type].length ? subscriptions[type].join(', ') : '— (audit/history only)'}\n- **Versions:** ${versions.map((v) => `v${v}`).join(', ')}${upcasters[type] ? ' (upcaster v1 → v2)' : ''}\n- **Queue:** ${subscriptions[type].map((s) => `\`ev.${s}\``).join(', ') || '—'}\n`;
  for (const v of versions) md += `\n**v${v}**\n\n${fieldsTable((schemas[type] as any)[v])}\n`;
}

md += `\n## Job queues\n\n| Queue | Producer → worker | Retries | Notes |\n|---|---|---|---|\n${queueRules.map((r) => `| \`${r[0]}\` | ${r[1]} | ${r[2]} | ${r[3]} |`).join('\n')}\n`;

md += `
Every queue keeps jobs that exhaust their retries in BullMQ's failed set: those are the dead letters. \`GET /api/ops/dead-letters\` lists them and \`POST /api/ops/dead-letters/<queue>/<id>/retry\` retries one after a fix.

## Department notifications and how to verify them

Each department receives \`POST <its endpoint>\` with a JSON body \`{ departmentId, seq, revisionNo, changes:[{candidateId, from, to}], sentAt }\` and the header

\`\`\`
x-ph-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
\`\`\`

To verify: recompute the HMAC over \`t + "." + raw body\` with the department's secret, compare in constant time, and reject timestamps outside your tolerance (replays). \`seq\` increases by one per department with no gaps: a department that sees a gap, or was down, calls \`GET /api/notifications/departments/me/events?after=<last seq>\` to catch up. Deliveries are retried with back-off (1 min doubling to 1 h) for 7 days, strictly in order per department.
`;

writeFileSync(new URL('../../docs/events.md', import.meta.url), md);
console.log('docs/events.md written');
