# Events and queues

_Generated from `packages/contracts` by `npx tsx tools/docs/gen-events.ts`. Do not edit by hand._

## How events travel

1. A service changes its state and, **in the same Postgres transaction**, writes the event to its `outbox` table (`appendEvent`). If the transaction rolls back, the event never existed.
2. The service's outbox relay picks unpublished rows (`FOR UPDATE SKIP LOCKED`) and adds one BullMQ job per subscribing service to `ev.<service>`, with **job id = event id**, then marks the rows published. A crash between the two re-publishes; the job id and the consumer's inbox absorb the duplicate.
3. A consumer applies each event in one transaction that first inserts the event id into its `inbox` table; if the id is already there the event is skipped. A crash mid-handler rolls both back and BullMQ redelivers.
4. Out-of-order delivery: events carry `aggregateVersion`; handlers ignore anything older than what they hold.
5. History: outbox rows are never deleted. `GET /internal/feed?after=<seq>&types=…` on each producer serves them, which is how read models are rebuilt and new subscribers back-fill.

## Envelope

| Field | Meaning |
|---|---|
| `id` | uuid, unique per event; the dedupe key |
| `type`, `version` | event type and schema version |
| `occurredAt` | system clock time (ISO) |
| `producer` | the only service allowed to write this type |
| `aggregateId`, `aggregateVersion` | what the event is about, and a per-aggregate version for ordering |
| `traceId` | the trace of the request or job that caused it (follow it in ops → Trace) |
| `causationId` | id of the event that caused this one, if any |
| `payload` | the body, below |

## Versioning rules

- Every version of every event has a schema in `packages/contracts/src/events.ts`. Within a major version, changes are **additive only**.
- A consumer declares the version it understands. Older events are walked up the upcaster chain (`upcasters.ts`); newer events are read with the older schema, which drops fields it does not know (tolerant reader).
- A breaking change is published in both shapes during the migration window (expand → migrate consumers → contract).
- Example (scenario 17): `AdmitCardIssued` v2 adds `reportingTime`. admit-cards publishes v2 (or v1 with `ADMIT_CARD_EVENT_VERSION=1`); public-query still reads it as v1, notifications reads it as v2 and upcasts v1 events.

## Catalogue

### ApplicationConfirmed

An application is complete: fee paid or waived. Carries everything allocation, admit cards, scoring and notifications need about the candidate.

- **Producer:** registration
- **Consumers:** exam-ops, admit-cards, scoring, notifications
- **Versions:** v1
- **Queue:** `ev.exam-ops`, `ev.admit-cards`, `ev.scoring`, `ev.notifications`

**v1**

| Field | Type | Required |
|---|---|---|
| `candidateId` | string | yes |
| `name` | string | yes |
| `dob` | string | yes |
| `phone` | string | yes |
| `hasWhatsapp` | boolean | yes |
| `submittedAt` | string | yes |
| `districtPrefs` | string[] | yes |
| `deptPrefs` | string[] | yes |
| `needsGroundFloor` | boolean | yes |
| `needsScribe` | boolean | yes |
| `photoKey` | string | yes |
| `photoVersion` | integer | yes |
| `feeMode` | 'PAID' \| 'WAIVED' | yes |

### PhotoUpdated

A confirmed candidate uploaded a new photo. Only that candidate's admit card is reissued.

- **Producer:** registration
- **Consumers:** admit-cards
- **Versions:** v1
- **Queue:** `ev.admit-cards`

**v1**

| Field | Type | Required |
|---|---|---|
| `candidateId` | string | yes |
| `photoKey` | string | yes |
| `photoVersion` | integer | yes |

### FeePaid

The exam fee is settled (confirmed by a gateway status query). At most one per candidate.

- **Producer:** payments
- **Consumers:** registration
- **Versions:** v1
- **Queue:** `ev.registration`

**v1**

| Field | Type | Required |
|---|---|---|
| `candidateId` | string | yes |
| `orderId` | string | yes |
| `amountPaise` | integer | yes |
| `gatewayTxnId` | string | yes |

### ObjectionFeePaid

The ₹100 fee for one objection is settled.

- **Producer:** payments
- **Consumers:** scoring
- **Versions:** v1
- **Queue:** `ev.scoring`

**v1**

| Field | Type | Required |
|---|---|---|
| `objectionId` | string | yes |
| `candidateId` | string | yes |
| `orderId` | string | yes |

### RefundIssued

An upheld objection was refunded (exactly once per objection).

- **Producer:** payments
- **Consumers:** scoring
- **Versions:** v1
- **Queue:** `ev.scoring`

**v1**

| Field | Type | Required |
|---|---|---|
| `objectionId` | string | yes |
| `candidateId` | string | yes |
| `refundId` | string | yes |
| `amountPaise` | integer | yes |

### SeatAssigned

A candidate's seat changed (first allocation or a move after a centre cancellation). Not emitted when a re-run leaves the seat unchanged.

- **Producer:** exam-ops
- **Consumers:** admit-cards
- **Versions:** v1
- **Queue:** `ev.admit-cards`

**v1**

| Field | Type | Required |
|---|---|---|
| `candidateId` | string | yes |
| `centreId` | string | yes |
| `centreName` | string | yes |
| `district` | string | yes |
| `shiftId` | string | yes |
| `seatNo` | integer | yes |
| `room` | string | yes |
| `groundFloor` | boolean | yes |
| `scribe` | boolean | yes |
| `assignmentVersion` | integer | yes |
| `runId` | string | yes |
| `reason` | 'ALLOCATION' \| 'CENTRE_CANCELLED' | yes |

### AllocationRunCompleted

An allocation run finished, with the hashes of its input and output (determinism proof).

- **Producer:** exam-ops
- **Consumers:** — (audit/history only)
- **Versions:** v1
- **Queue:** —

**v1**

| Field | Type | Required |
|---|---|---|
| `runId` | string | yes |
| `kind` | 'FULL' \| 'CENTRE_CANCELLED' | yes |
| `inputHash` | string | yes |
| `outputHash` | string | yes |
| `assigned` | integer | yes |

### AttendanceRecorded

A centre's attendance for a shift was accepted (highest centre sequence wins).

- **Producer:** exam-ops
- **Consumers:** scanning, scoring
- **Versions:** v1
- **Queue:** `ev.scanning`, `ev.scoring`

**v1**

| Field | Type | Required |
|---|---|---|
| `centreId` | string | yes |
| `shiftId` | string | yes |
| `centreSeq` | integer | yes |
| `records` | object[] | yes |

### AdmitCardIssued

A new admit card version exists. v2 adds the reporting time.

- **Producer:** admit-cards
- **Consumers:** public-query, notifications
- **Versions:** v1, v2 (upcaster v1 → v2)
- **Queue:** `ev.public-query`, `ev.notifications`

**v1**

| Field | Type | Required |
|---|---|---|
| `candidateId` | string | yes |
| `cardId` | string | yes |
| `version` | integer | yes |
| `pdfKey` | string | yes |
| `centreId` | string | yes |
| `centreName` | string | yes |
| `shiftId` | string | yes |
| `seatNo` | integer | yes |
| `room` | string | yes |
| `maskedName` | string | yes |
| `issuedAt` | string | yes |

**v2**

| Field | Type | Required |
|---|---|---|
| `candidateId` | string | yes |
| `cardId` | string | yes |
| `version` | integer | yes |
| `pdfKey` | string | yes |
| `centreId` | string | yes |
| `centreName` | string | yes |
| `shiftId` | string | yes |
| `seatNo` | integer | yes |
| `room` | string | yes |
| `maskedName` | string | yes |
| `issuedAt` | string | yes |
| `reportingTime` | string | yes |

### AdmitCardRevoked

An admit card version is no longer valid (replaced or withdrawn).

- **Producer:** admit-cards
- **Consumers:** public-query
- **Versions:** v1
- **Queue:** `ev.public-query`

**v1**

| Field | Type | Required |
|---|---|---|
| `candidateId` | string | yes |
| `cardId` | string | yes |
| `version` | integer | yes |
| `reason` | string | yes |

### AdmitCardRunProgress

Progress of a bulk admit-card run, for status pages.

- **Producer:** admit-cards
- **Consumers:** public-query
- **Versions:** v1
- **Queue:** `ev.public-query`

**v1**

| Field | Type | Required |
|---|---|---|
| `runId` | string | yes |
| `total` | integer | yes |
| `done` | integer | yes |

### SheetCaptured

An answer sheet was read (by machine or by a person) and is ready to score.

- **Producer:** scanning
- **Consumers:** scoring
- **Versions:** v1
- **Queue:** `ev.scoring`

**v1**

| Field | Type | Required |
|---|---|---|
| `sheetId` | string | yes |
| `serial` | string | yes |
| `candidateId` | string | yes |
| `shiftId` | string | yes |
| `responses` | string | yes |
| `imageKey` | string | yes |
| `sha256` | string | yes |
| `source` | 'MACHINE' \| 'MANUAL' | yes |

### SheetFlagged

A sheet must not be scored as-is: needs review, corrupt, conflicting image, or the candidate was marked absent.

- **Producer:** scanning
- **Consumers:** scoring
- **Versions:** v1
- **Queue:** `ev.scoring`

**v1**

| Field | Type | Required |
|---|---|---|
| `sheetId` | string | yes |
| `candidateId` | string | yes |
| `reason` | 'ABSENT_WITH_SHEET' \| 'CONFLICT' \| 'CORRUPT' \| 'NEEDS_REVIEW' | yes |

### ObjectionsDecided

Verdicts for paid objections once the final key is published.

- **Producer:** scoring
- **Consumers:** payments
- **Versions:** v1
- **Queue:** `ev.payments`

**v1**

| Field | Type | Required |
|---|---|---|
| `decisions` | object[] | yes |

### ResultRevisionStaged

A result revision is staged and armed to become visible at visibleFrom. The results themselves are in object storage (claim check).

- **Producer:** scoring
- **Consumers:** public-query, notifications
- **Versions:** v1
- **Queue:** `ev.public-query`, `ev.notifications`

**v1**

| Field | Type | Required |
|---|---|---|
| `revisionNo` | integer | yes |
| `visibleFrom` | string | yes |
| `reason` | string | yes |
| `normalisationVersion` | integer | yes |
| `keyVersions` | object | yes |
| `meritHash` | string | yes |
| `resultsObjectKey` | string | yes |
| `count` | integer | yes |

### ResultRevisionDisarmed

A staged revision failed its re-check before its minute and must not be shown.

- **Producer:** scoring
- **Consumers:** public-query, notifications
- **Versions:** v1
- **Queue:** `ev.public-query`, `ev.notifications`

**v1**

| Field | Type | Required |
|---|---|---|
| `revisionNo` | integer | yes |
| `reason` | string | yes |

### SelectionChanged

A revision changed selections for one department (sent to that department, signed).

- **Producer:** scoring
- **Consumers:** notifications
- **Versions:** v1
- **Queue:** `ev.notifications`

**v1**

| Field | Type | Required |
|---|---|---|
| `revisionNo` | integer | yes |
| `departmentId` | string | yes |
| `changes` | object[] | yes |

## Job queues

| Queue | Producer → worker | Retries | Notes |
|---|---|---|---|
| `ev.<service>` | outbox relay of the producer → that service's event consumer | 5 attempts, exponential back-off from 1 s; then kept in the failed set (dead letters) and alerted | one queue per consuming service; job id = event id |
| `allocation.run` | exam-ops → allocation-worker | 3 attempts | concurrency 1 + Postgres advisory lock |
| `admit-card.urgent` | admit-cards → admit-card-worker | 5 attempts, exponential | own worker slots: reissues never wait behind bulk |
| `admit-card.bulk` | admit-cards → admit-card-worker | 5 attempts, exponential | 200 candidates per job |
| `scan.read` | scanning → scan-worker | 3 attempts, then quarantined as corrupt + alert | one sheet per job |
| `scoring.chunk` | scoring → scoring-worker | 5 attempts; exhausted → rescoring run STALLED, publication blocked | 1,000 sheets per job |
| `notify.sms` | notifications → sms-worker | retries with back-off on vendor 429/5xx | global limiter: 100 messages/s |
| `notify.whatsapp` | notifications → whatsapp-worker | retries with back-off | configurable limiter |
| `webhook.dept` | notifications → webhook-worker | back-off 1 min doubling to 1 h, for 7 days | one delivery in flight per department (strict order) |
| `payments.reconcile` | payments → payments-worker | repeatable every 60 s + on each callback | status query is the source of truth |

Every queue keeps jobs that exhaust their retries in BullMQ's failed set: those are the dead letters. `GET /api/ops/dead-letters` lists them and `POST /api/ops/dead-letters/<queue>/<id>/retry` retries one after a fix.

## Department notifications and how to verify them

Each department receives `POST <its endpoint>` with a JSON body `{ departmentId, seq, revisionNo, changes:[{candidateId, from, to}], sentAt }` and the header

```
x-ph-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```

To verify: recompute the HMAC over `t + "." + raw body` with the department's secret, compare in constant time, and reject timestamps outside your tolerance (replays). `seq` increases by one per department with no gaps: a department that sees a gap, or was down, calls `GET /api/notifications/departments/me/events?after=<last seq>` to catch up. Deliveries are retried with back-off (1 min doubling to 1 h) for 7 days, strictly in order per department.
