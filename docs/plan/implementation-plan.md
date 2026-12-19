# ParikshaHub: implementation plan (draft for review)

> **Historical document.** This is the plan written and approved before any code. What was actually built, and how it differs (SeaweedFS instead of MinIO, whose images are no longer published; BullMQ for events as well as jobs), is in [docs/solution.md](../solution.md).

> Status: **draft, waiting for your approval. Nothing has been built yet.**
> Written: Sat 19 Dec 2026, 17:00 IST. Deadline: **Sun 20 Dec 2026, 17:00 IST** (about 24 hours).
> UI design (clickable canvas of the key screens): see section 13.

---

## 0. What the hiring email changed

The email overrides parts of the PDF:

| PDF said | Email says | Effect on the plan |
|---|---|---|
| 5–6 Dec | **19 Dec 10:00 → 20 Dec 17:00 IST** | ~24 hours of build time left from now |
| Deploy at a public URL with logins per role | **No deployment.** Leave the field blank or write "Not deployed" | Everything runs locally with `docker compose`. Demo logins still seeded. The video is recorded from the local run |
| Full scale (9 lakh) | "Build and test a scaled-down version. Full scale is not needed. Report real numbers from your load test and explain how the system would grow." | This relaxes **data volume only**, not scope: the scenarios, invariants and levels are unchanged. Live demo runs at ~20k–50k applicants; pure algorithms are also benchmarked in-process at full 9 lakh scale |
| Open questions: email the board | **Assume, write it down, carry on** | Section 3 is the assumption register; it becomes part of `docs/solution.md` |

---

## 1. Stack

The brief fixes the stack, so this is **not MERN** (it mandates PostgreSQL, not MongoDB).

| Layer | Choice | Why this one |
|---|---|---|
| Frontend | React 18 + Vite + React Router, plain CSS with design tokens | Mandated. No UI kit: "a plain, working interface is enough", and every extra dependency must be defended |
| Backend | Node 22 LTS + Express + TypeScript | Mandated |
| Database | PostgreSQL 16, **Drizzle ORM** + drizzle-kit SQL migrations | Each service has its own schema file and migrations folder; raw SQL (`FOR UPDATE SKIP LOCKED`, partial unique indexes, advisory locks) is first-class. Prisma's one-generated-client model is awkward with 8 service-owned databases |
| Cache | Redis 7 (AOF on) | Mandated |
| Broker + queues | **BullMQ on Redis for both events and jobs** (see 1.1) | Defended below |
| Object storage | MinIO (S3-compatible) | Runs locally, same API as S3 |
| PDFs / QR | pdfkit, qrcode | Pure JS, no headless browser (Chromium would cost ~300 MB/worker and be slow) |
| Validation / logs | zod, pino (JSON logs with `traceId`) | Shared schemas for HTTP and events |
| Tests | vitest, fast-check (property tests), supertest | fast-check covers "random sequences of actions" |
| Load test | k6 (official Docker image) | Reviewer needs nothing but Docker |

### 1.1 Broker decision (the one we must defend)

| Option | For | Against | Verdict |
|---|---|---|---|
| **A. BullMQ on Redis for events and jobs** | No new infrastructure: Redis is already mandated. One tool to learn and explain live. BullMQ gives priorities, global rate limiting (SMS 100/s), retries with exponential back-off, delayed retries (webhooks for a day), stalled-job recovery when a worker is killed, and a failed set (dead letters), all built in, for events and jobs alike | Redis is memory-bound and loses up to 1 s on a crash. Fan-out needs a subscription table (which service wants which event), kept in the shared `contracts` package | **Pick.** Loss is covered because Postgres, not Redis, is the system of record: every event and job is first written to an outbox table in the same transaction as the state change, and a sweeper re-publishes anything not confirmed. The broker is a transport |
| B. Redis Streams for events + BullMQ for jobs | True pub/sub: a new consumer group can start reading without touching the producer | Two tools; we would hand-write consumer groups, crash re-delivery (`XAUTOCLAIM`), retry counts and a dead-letter stream (~150 lines you would have to explain) | Close second. Not worth the extra code in one day |
| C. RabbitMQ | Textbook broker, quorum queues, DLX, priority queues, management UI | One more component; back-off, delayed retry and rate limiting need TTL-queue tricks or plugins | Named in the solution doc as the move if Redis memory becomes the limit |
| D. Kafka / Redpanda | Long retention, huge throughput | Heavy on a laptop, overkill for ~40 events/s average | Rejected for this scale |

Two patterns on one tool, kept apart by naming:
- **Events** are facts ("FeePaid", "SheetScored"). The outbox relay copies each event into one queue per subscribing service (`ev.<service>`), like a topic fanned out to per-subscriber queues. Each service reads only its own `ev.` queue.
- **Jobs** are work ("generate cards 1–200", "send these 100 SMS"). Competing workers, priorities, rate limits. Queues named by job (`admit-card.bulk`).

### 1.2 Dodo Payments test key: not used

You offered the key "if we need" it. We don't: the brief says there are no real gateways and asks for a **payment-gateway simulator with switches to inject failures** (time-outs, duplicate callbacks, a callback an hour late, callback and status query disagreeing). A real sandbox cannot inject those on demand, needs internet and a secret, and the repo must be public with no secrets. So payments go through a `PaymentGateway` interface with a simulator behind it; a real adapter (Dodo, Razorpay) could be added later without touching the payment logic. **The key will not appear anywhere in the repo.**

---

## 2. Requirements derived from what people said

| Who | What they said | Requirement we derive | Invariant / scenario |
|---|---|---|---|
| Chairman | Published result must never be wrong, live at the exact minute for everyone, corrections visible and explained | Publish gate with hard preconditions; results staged before the minute but invisible until it; immutable numbered revisions with reasons and per-candidate diffs | I6, I7, S12, S14 |
| Controller | No centre over capacity; ground floor and scribes; fair; re-run gives same result; centres cancel 3 days before | Seats as physical rows; two-pass allocation (accessibility first); total ordering; input/output hashes; incremental minimum-disturbance reallocation | I2, I3, S2, S3 |
| Finance | Gateway times out and repeats callbacks; one fee per applicant; ₹100 per objection, refunded once if upheld | One active fee order per applicant; idempotent callback handling; reconciliation by status query; ledger with unique refund per objection | I1, S1, S9 |
| Scanning agency | 2 lakh images a night, broken uploads, duplicate batches, unreadable sheets | Manifest-first resumable upload at sheet granularity; dedupe by sheet serial + content hash; human review queue; corrupt-image quarantine | I4, S7, S8, S16 |
| Subject experts | Provisional key, objections, revised key, multiple correct answers, dropped questions | Versioned answer keys as data; per-question options `{correct:[...]}` or `{dropped:true}`; rescoring saga | I5, S10 |
| IT cell | 20 lakh visitors in the first hour; SMS 100/s, 2% silent drops; WhatsApp costlier, late receipts | Read model + cache independent of scoring; rate-limited SMS; delivery timeout then fallback channel; no repeats per channel | I9, S12, S13 |
| Departments | Know at once if a selection changes, even if our server was down | Signed webhooks with ordered per-department sequence numbers, retried for 7 days, plus a pull feed to catch up | S14 |
| Helpdesk | Where is my admit card? Why did my marks change? | Admit card status with queue position; per-question change explanation between provisional and final | S6, S10 |

---

## 3. Conflicts and open questions: what we decided

Each of these becomes a short entry in `docs/solution.md`.

| # | Conflict or gap | Decision | Why |
|---|---|---|---|
| C1 | **SMS cap vs 30-minute target.** 100 SMS/s × 1,800 s = 1.8 lakh. 9 lakh by SMS alone takes 2.5 hours | Send on **WhatsApp and SMS in parallel**: WhatsApp for everyone with a WhatsApp number, SMS for the rest at the cap, SMS fallback for WhatsApp failures and vice versa. Result lookup is always available, so a late message never blocks a candidate. Recommend a second SMS vendor in operations.md | The target is impossible on one channel; this is the cheapest mix that meets it |
| C2 | **"QR anyone can check" vs "no one sees another candidate's details or photo"** | Public QR check shows only: valid / replaced / withdrawn, roll number, **masked** name (R\*\*\*\* K\*\*\*\*), centre, shift, card version. Never the photo, DOB or phone. The photo match happens against the printed card; a logged-in invigilator role may see the photo | Satisfies both: verification without disclosure |
| C3 | **"By preference, then application time" vs "accessibility needs must be met"** | Two passes: candidates with accessibility needs first (by application time) into ground-floor or scribe-capable seats, then everyone else into what is left. A candidate with a disability may take a ground-floor seat ahead of an earlier applicant | "Must be met" is a hard constraint; the ordering rule is a fairness rule within it |
| C4 | Nobody fits in any of their 3 districts | Fall back to other districts in a fixed order (district code), flag `OUTSIDE_PREFERENCE` for the controller. If total seats < candidates, the run fails before writing anything | "Exactly one seat" wins over preferences; never a silent drop |
| C5 | **"Re-run gives the same result" vs centres cancelling** | Determinism is defined over an input snapshot (hash stored with the run). A cancellation is not a re-run: it is a separate, also-deterministic reallocation that moves only the affected candidates | Otherwise one cancellation would reshuffle 9 lakh people |
| C6 | Which shift does a candidate sit? | The allocator assigns the shift (balancing load); candidates choose districts, not shifts | Not specified; balancing leaves spare seats everywhere, which helps cancellations |
| C7 | Where do a cancelled centre's candidates go? | Same shift (same paper and date) → same district other centre → next preferred district → fallback. Accessibility candidates first. Nobody else moves | Minimum disturbance, as the controller asked |
| C8 | **"Never wrong" vs "exactly on the minute"** | Preconditions checked when scheduling and again at the minute; if they fail at the minute, publication is **blocked, not partial**, and ops is alerted | Late beats wrong; the chairman ranked correctness first |
| C9 | When must scoring wait for manual review? | Raw per-sheet scoring never waits. **Normalisation of a shift waits** until every sheet of that shift is resolved (scored, adjudicated, or confirmed absent), because the shift mean and SD depend on all of them. Publication waits for all shifts | The only step that needs every sheet is the statistics |
| C10 | Normalisation details | Population SD; overall mean and SD over all candidates pooled across shifts; round half away from zero to 2 dp; raw marks kept as integer quarter-marks so arithmetic is exact; a shift with SD = 0 blocks normalisation and alerts | Removes ambiguity and float drift; reproducible to the paisa |
| C11 | Merit ties can survive both tie-breakers | Normalised desc → wrong answers asc → DOB asc (earlier first) → application number asc | A total order is needed for determinism |
| C12 | How do merit ranks become selections for 40 departments? | Each candidate ranks up to 3 departments when applying; each department has a vacancy count; selection walks the merit list and gives each candidate their highest-preferred department with a vacancy. Reservation categories are out of scope (documented) | Not specified; this is the simplest fair, deterministic rule |
| C13 | What does "objection upheld" mean? | Per question: if the final key changes or drops question q, every paid objection on q is upheld and refunded once. One objection per candidate per question | The key revision is per question; anything else needs a human verdict per filing |
| C14 | Callback and status query disagree | Neither alone finalises. A callback triggers a status query; the order is PAID when the status query confirms. A reconciliation job re-queries pending orders with back-off. A second capture for an already-paid applicant is auto-refunded (net charged once). A late callback on a PAID order is a logged no-op | Status query is the authoritative read; callbacks are hints |
| C15 | Attendance arrives late and out of order | Each centre record carries the centre's own sequence number and time; the highest sequence wins regardless of arrival order. A sheet for a candidate marked absent becomes `ABSENT_WITH_SHEET`, goes to review, and is not scored | Arrival order is meaningless for offline centres |
| C16 | Helpdesk needs candidate data vs privacy | Helpdesk sees status, centre and mark explanations, never photo or answer sheet; every lookup is audited | Least privilege for invariant 10 |
| C17 | Same sheet serial uploaded with a different image | Never silently replaced: flagged as a conflict for human review | "No sheet is lost" also means no sheet is overwritten |
| C18 | A correction removes someone's selection | The old selection shows as **withdrawn** everywhere (portal, department feed, QR); the candidate and affected departments are notified once per revision | Invariants 7 and 8 |
| C19 | "Time can be told" | All services read time from a shared clock (`real time + offset`, or frozen) that ops and tests can set and advance | Publication minute, reconciliation windows, delivery time-outs and webhook retries become testable |

---

## 4. What we build first, and why

Everything in the brief is about a week of work. We have a day. The order:

1. **Foundation (platform library).** Outbox, inbox, event consumer, job helpers, clock, trace ID, auth, fault switches. Every invariant rests on these, so they come first and are tested on their own.
2. **A thin end-to-end slice.** One candidate: apply → pay → allocate → admit card → sheet upload → score → publish → look up → notified. Proves the event backbone early and is exactly the path the video needs.
3. **Minimum level:** scenarios **1, 2, 4, 7, 10** through the runner, plus the solution document.
4. **Strong level:** scenarios **3, 5, 9, 11, 12, 13, 16**, property tests for invariants 2–4, the results read model that survives scoring going down, the load test, operations doc with real numbers. (The public URL requirement is gone.)
5. **Stretch (Outstanding):** **14, 15, 18, 17**, then 6 and 8, cross-service trace viewer.

**Cut rule:** if a checkpoint slips, drop UI polish first, then stretch scenarios. Never drop invariant checks, tests for what we claim, or the honesty table in the solution doc.

---

## 5. Architecture

### 5.1 Picture

```mermaid
flowchart LR
  subgraph Clients
    WEB[React app via nginx]
    HUB[Hub simulator]
    DEPT[Department simulator]
  end
  subgraph Services["Services (each owns its Postgres database)"]
    REG[registration]
    PAY[payments]
    OPS_EX[exam-ops]
    ADM[admit-cards]
    SCN[scanning]
    SCO[scoring]
    NOT[notifications]
    PQ[public-query<br/>read models]
    OPS[ops]
  end
  subgraph Workers["Workers (BullMQ)"]
    W1[allocation-worker]
    W2[admit-card-worker]
    W3[scan-worker]
    W4[scoring-worker]
    W5[sms-worker]
    W6[whatsapp-worker]
    W7[webhook-worker]
  end
  subgraph Infra
    PG[(PostgreSQL)]
    RS[(Redis: queues, cache, clock)]
    S3[(MinIO)]
  end
  subgraph Sims[Simulators with fault switches]
    PGW[payment gateway]
    SMS[SMS vendor]
    WA[WhatsApp vendor]
  end
  WEB --> REG & PAY & OPS_EX & ADM & SCO & PQ & OPS
  HUB --> SCN
  PAY <--> PGW
  W5 --> SMS
  W6 --> WA
  W7 --> DEPT
  Services -- outbox relay → ev.service queues --> RS
  RS -- each service reads its own ev. queue --> Services
  Services -- job queues --> RS --> Workers
  Services --- PG
  ADM & SCN & REG --- S3
```

### 5.2 Services and workers

Each service: Express API, its **own Postgres database and DB user** (it cannot even connect to another's), an outbox relay, an event consumer, and `/internal/invariants` and `/internal/feed` endpoints. All Node services build from **one Docker image** with a different start command, so the build is done once.

| Service | Owns | Publishes | Consumes | Worker(s) |
|---|---|---|---|---|
| **registration** | applicants, staff users and login, photos (S3), district and department preferences, accessibility needs, fee waiver | ApplicationSubmitted, PhotoUpdated, ApplicationConfirmed | FeePaid | none |
| **payments** | fee orders, attempts, gateway transactions, ledger, refunds, reconciliation | FeePaid, ObjectionFeePaid, RefundIssued | ObjectionsDecided | reconciliation (repeatable job in the service) |
| **exam-ops** | districts, centres, shifts, physical seats, allocation runs, assignments, cancellations, attendance | SeatAssigned, SeatReassigned, AllocationRunCompleted, AttendanceRecorded | ApplicationConfirmed | **allocation-worker** |
| **admit-cards** | card versions, generation runs and tasks, PDFs (S3), QR tokens | AdmitCardIssued, AdmitCardRevoked, AdmitCardRunProgress | ApplicationConfirmed, PhotoUpdated, SeatAssigned, SeatReassigned | **admit-card-worker** (bulk + urgent queues) |
| **scanning** | hubs, batches and manifests, sheets, images (S3), review tasks, quarantine | SheetCaptured, SheetFlagged, SheetResolved | AttendanceRecorded | **scan-worker** |
| **scoring** | answer key versions, objections, sheet scores, normalisation versions, merit lists, selections, result revisions, publication schedule, rescoring saga | AnswerKeyPublished, ObjectionsDecided, SheetScored, NormalisationComputed, ResultRevisionStaged, ResultRevisionPublished, SelectionChanged | SheetCaptured, SheetResolved, ObjectionFeePaid, RefundIssued | **scoring-worker** |
| **notifications** | notification intents, attempts per channel, delivery receipts, department subscriptions and delivery log | NotificationDelivered, NotificationExhausted | AdmitCardIssued, AdmitCardRevoked, ResultRevisionPublished, SelectionChanged | **sms-worker, whatsapp-worker, webhook-worker** |
| **public-query** | read models only: admit-card status, QR verify, result lookup, revision history | nothing | AdmitCardIssued/Revoked/RunProgress, ResultRevisionStaged/Published | none (rebuild command) |
| **ops** | nothing of its own: clock control, queue depths, dead letters, traces, simulator fault switches, invariant report (calls every service's `/internal/invariants`) | nothing | nothing | none |

**Simulators** (same image, separate containers so any one can be killed): `payment-gateway-sim`, `sms-sim`, `whatsapp-sim`, `hub-sim`, `department-sim`. Each has `POST /_faults` (for example `{ "duplicateCallback": true, "lateCallbackMs": 3600000, "dropRate": 0.02, "down": true }`).

**Infra:** `postgres` (one server, 8 databases, 8 users), `redis` (AOF everysec), `minio` + bucket init, `nginx` (serves the React build and routes `/api/<service>/` to services).

**Why these boundaries:** each service is one stakeholder's area with its own invariant (money, seats, cards, sheets, marks, messages); each worker has its own scaling profile (CPU-bound PDFs, I/O-bound uploads, rate-limited vendors); and the read side is split out so result day does not depend on the scoring side being up.

**If we fall behind:** `ops` folds into `public-query`'s admin routes, and `admit-cards` can merge into `exam-ops`. Neither changes the invariants.

### 5.3 Repository layout

```
parikshahub/
  docker-compose.yml          # everything; profiles: default, test, runner, load
  Dockerfile                  # one image for all Node services, workers and simulators
  packages/
    platform/                 # db, outbox + relay, event consumer + inbox, jobs, clock, trace, auth, faults, s3, http
    contracts/                # event schemas per type and version (zod), upcasters, queue names
    domain/                   # pure functions: allocation, scoring, normalisation, merit, selection, revision diff
  services/<name>/src/        # main.ts, api.ts, schema.ts, consumers.ts, worker.ts, invariants.ts
  services/<name>/drizzle/    # SQL migrations
  simulators/<name>/
  web/                        # React + Vite
  tools/runner/               # scenario runner + invariant checker (also run by vitest)
  tools/seed/                 # demo data (fake names only)
  tools/load/                 # k6 script
  docs/                       # solution.md, openapi.yaml, events.md, operations.md, plan/
```

### 5.4 Commands the reviewer runs (only Docker needed)

| Goal | Command |
|---|---|
| Whole platform + demo data | `docker compose up --build` |
| Scale a worker | `docker compose up -d --scale admit-card-worker=3` |
| Kill / restart one component | `docker compose kill scoring-worker` / `docker compose start scoring-worker` |
| Test suite | `docker compose run --rm tests` |
| One scenario | `docker compose run --rm runner scenario 4 --seed 42` |
| All scenarios | `docker compose run --rm runner all --seed 42` |
| Invariant report | `docker compose run --rm runner invariants` |
| Load test | `docker compose run --rm k6` |

---

## 6. Messaging design

### 6.1 Event envelope

```json
{
  "id": "0193e5c2-…",            // uuid v7, dedupe key
  "type": "SheetScored",
  "version": 2,
  "occurredAt": "2026-12-20T04:30:00.000Z",
  "producer": "scoring",
  "aggregateId": "sheet:SH-0004211",
  "aggregateVersion": 3,          // consumers ignore anything older than what they have
  "traceId": "tr_…",
  "causationId": "<id of the event or request that caused it>",
  "payload": { }
}
```

### 6.2 State and events never disagree

- **Producer side: transactional outbox.** The state change and the outbox row are written in one Postgres transaction. A relay loop takes unpublished rows (`FOR UPDATE SKIP LOCKED`), adds one job per subscribing service to its `ev.<service>` queue (job ID = event ID), and marks the row published. A crash between the two means a duplicate delivery, never a lost one.
- **Outbox rows are kept forever.** They are the service's history: `GET /internal/feed?after=<seq>` serves them, which is how read models are rebuilt (S18) and how a new subscriber back-fills, without reading another service's database.
- **Consumer side: inbox.** Each handler runs in a transaction that first inserts the event ID into `inbox` (`ON CONFLICT DO NOTHING`); if it already exists, skip. Then apply and commit. A consumer killed mid-handler leaves the job "stalled"; BullMQ hands it to another worker after the lock expires (~30 s). After 5 failed attempts with back-off it stays in the failed set (dead letters), ops is alerted, and the queue keeps moving.
- **Out of order:** handlers compare `aggregateVersion` and ignore older ones.

### 6.3 Event versioning (S17)

- `contracts` holds a zod schema for **every** version of every event, plus upcasters (v1 → v2).
- Consumers upcast old versions to the newest they know. For versions newer than they know, changes within a major are **additive only**, so a v1 consumer reads a v2 event by ignoring new fields (tolerant reader).
- For a breaking change the producer **publishes both versions** during the migration window (expand, migrate consumers, contract).
- S17 runs a v1-only consumer and a v2 consumer side by side reading the same events.

### 6.4 Job queues

The database is the truth for jobs too: the job's intent is a row (for example `admit_card_tasks`) written in the same transaction; the BullMQ job carries only IDs. A sweeper re-enqueues tasks that are pending with no live job.

| Queue | Producer → worker | Unit of work | Limits and priority | Retries | Dead letters |
|---|---|---|---|---|---|
| `ev.<service>` (one per consuming service) | outbox relays → that service's event handler | one event | concurrency per service; order not assumed (aggregate versions) | 5, exponential | failed set + alert |
| `allocation.run` | exam-ops → allocation-worker | one run | concurrency 1 + Postgres advisory lock | 3, exponential | failed set + alert |
| `admit-card.urgent` | admit-cards → admit-card-worker | one candidate | **own queue with reserved worker slots**, so reissues never wait behind bulk | 5, exponential | failed set + alert |
| `admit-card.bulk` | admit-cards → admit-card-worker | 200 candidates | normal | 5, exponential | failed set + alert |
| `scan.read` | scanning → scan-worker | one sheet | normal | 3, then quarantined as corrupt (S16) | quarantine table + alert |
| `scoring.chunk` | scoring → scoring-worker | 1,000 sheets | normal | 5, exponential | saga marked stalled; publication blocked |
| `notify.sms` | notifications → sms-worker | 100 recipients | **global limiter 100/s**; vendor 429 → back off | 5 | intent marked for fallback |
| `notify.whatsapp` | notifications → whatsapp-worker | 100 recipients | configurable limiter | 5 | intent marked for fallback |
| `webhook.dept` | notifications → webhook-worker | one delivery | one in flight per department (keeps order) | back-off 1 min → capped 1 h, for 7 days | delivery log + alert |
| `payments.reconcile` | payments (repeatable) | pending orders older than 2 min | every minute | n/a | exceptions list for finance |

**Back-pressure:** when a vendor or department slows down, jobs wait in the queue (delayed, with back-off) instead of being dropped or hammering it. Public endpoints use a Redis token bucket and return `429` with `Retry-After` instead of falling over.

### 6.5 Tracing and time

- **Trace:** nginx or the first service creates `x-trace-id`; it travels in HTTP headers, event envelopes and job data. Every log line carries it. Each service also appends small span records to a capped Redis list (a trace log, not the broker); `ops` shows one trace as a timeline across services. (In production this would be OpenTelemetry; documented, not built.)
- **Clock:** `clock.now()` = real time + offset, or a frozen time, stored in Redis and cached for 500 ms. Ops and tests can `set`, `advance` and `freeze` it.

---

## 7. Invariants: how each is enforced and proved

| # | Invariant | Mechanism (enforced by the database where possible) | Proof |
|---|---|---|---|
| I1 | Fee charged once; upheld objection refunded once | Partial unique index: one active exam-fee order per applicant; gateway transaction ID unique; forward-only state machine; ledger `UNIQUE(order_id, kind)`; refund `UNIQUE(objection_id)`; refund request carries an idempotency key to the gateway | S1, S9 + property test over random interleavings of callbacks, status queries, time-outs and retries |
| I2 | No centre and shift over capacity | **Seats are pre-created rows** (one per physical seat); allocation claims a seat row, so overfilling is physically impossible | S2, S3 + property test |
| I3 | Exactly one seat each; re-run identical | `UNIQUE(candidate_id)` on seat; post-run check that every confirmed candidate has one; pure allocation function with total sort order; input hash + output hash stored per run | S2 (run twice, compare hashes) + property test |
| I4 | No sheet lost or scored twice | Manifest per batch (expected vs received → "missing" list); `UNIQUE(sheet_serial)` + content hash; score `UNIQUE(sheet_id, key_version_id)`, upserts | S7, S11 + property test (random uploads, duplicates, breaks, resumes, crashes) |
| I5 | Every mark traces to image, key version, normalisation version | Score rows store image object key + SHA-256, key version ID; result rows store normalisation version ID; the candidate's result page shows all three | S10, S14 |
| I6 | Publish only when every sheet scored on the final key; nobody sees it early | Precondition query (all sheets resolved, all scored on final key, normalisation on final key, no open review); checked at staging and at the minute; read model only returns revisions with `visibleFrom <= clock.now()` | S12 (probe before and at the minute) |
| I7 | No silent change | Revisions are immutable rows, numbered, with a required reason and a stored per-candidate diff; events to candidates and departments | S14 |
| I8 | Replaced or withdrawn card/selection invalid everywhere, QR too | Card and selection status live in the read model; the QR holds a signed card ID + version and is checked against current status; old PDFs refuse to download | S3, S5 |
| I9 | Everyone notified on ≥1 channel; no duplicates per channel | `UNIQUE(intent_id, channel)` on attempts; delivery time-out → fallback channel; sweeper drives every intent to delivered or "exhausted → shown in portal and reported" | S13 |
| I10 | No one sees another candidate's data | JWT roles; candidate routes scoped to the token's subject; short-lived presigned URLs issued only after an ownership check; public endpoints return masked data | Tests that try to read another candidate's card, photo, sheet and result |

---

## 8. Scenarios: approach and tier

| # | Scenario | Approach (short) | Tier |
|---|---|---|---|
| 1 | Pay; gateway times out; success callback twice, one an hour late | One order per applicant reused on retry; callbacks deduped by gateway txn ID; status-query confirmation; clock advanced 1 h for the late one | **Min** |
| 2 | Allocation for 9 lakh; no overfill; accessibility met; re-run identical | Two-pass deterministic allocator; seats as rows; hashes compared. Live run at demo scale, plus an in-process benchmark at 9 lakh | **Min** |
| 3 | Centre with 900 cancels 3 days before | Incremental reallocation of only its candidates; card v2 via urgent queue; v1 revoked; one notification each | Strong |
| 4 | Admit cards for 9 lakh; worker killed halfway | Task rows + chunk jobs; deterministic S3 keys; stalled job re-delivered; gaps/duplicates check | **Min** |
| 5 | Photo updated after card generated | PhotoUpdated → new card version for that candidate only → urgent queue | Strong |
| 6 | Thousands download while generation runs | Status from read model with queue position; presigned S3 download; rate limit + 429 | Stretch |
| 7 | Upload breaks halfway and resumes; same batch uploaded twice | Manifest first; `GET /batches/:id/missing`; per-sheet idempotent PUT | **Min** |
| 8 | 3,000 unreadable sheets | Review queue; raw scoring continues; normalisation of that shift waits (C9) | Stretch |
| 9 | 12,000 objections; upheld refunded once | Objection fee orders; per-question verdict from the final key; refunds with idempotency keys | Strong |
| 10 | Revised key: 3 answers changed, 1 dropped | Rescoring saga → new normalisation version → new staged revision; per-question explanation | **Min** |
| 11 | Scoring worker crashes during 3 lakh rescore | Chunked jobs, stalled recovery, idempotent upserts, saga progress table | Strong |
| 12 | Live at the minute for all; lookups work with scoring stopped | Staged read model gated by clock; Redis cache + own DB; S12 stops scoring containers mid-test | Strong |
| 13 | 9 lakh SMS, 100/s, 2% silent drops | Rate-limited queue; delivery receipts; time-out → WhatsApp fallback; no repeat per channel | Strong |
| 14 | Wrong normalisation after publication; department down a day | Revision 2 with reason; ranks change; signed webhooks retried for 7 days + pull feed | Stretch |
| 15 | Late, out-of-order attendance; absent candidate with a sheet | Centre sequence numbers; `ABSENT_WITH_SHEET` flag | Stretch |
| 16 | Corrupt image in the queue | Fails fast, quarantined, alert raised; others continue | Strong |
| 17 | Event changes shape; old and new versions side by side | Dual publish + upcasters; two consumers live | Stretch |
| 18 | Merit list deleted, rebuilt from history | Replay scoring's own event log; hash equals the published revision's hash | Stretch |

---

## 9. Key data (per service, short)

- **payments:** `fee_orders(id, applicant_id, purpose, amount_paise, status, idempotency_key)` with a partial unique index; `gateway_events(gateway_txn_id UNIQUE, raw, received_at)`; `ledger(order_id, kind, amount, UNIQUE(order_id, kind))`; `refunds(objection_id UNIQUE, status, gateway_refund_id)`.
- **exam-ops:** `centres(id, district, cancelled_at)`, `seats(centre_id, shift_id, seat_no, ground_floor, scribe_ok, candidate_id UNIQUE NULL)`, `allocation_runs(id, input_hash, output_hash, status)`, `attendance(candidate_id, centre_seq, status)`.
- **admit-cards:** `cards(candidate_id, version, status, pdf_key, seat_snapshot, photo_version, UNIQUE(candidate_id, version))`, `runs`, `tasks(run_id, candidate_id, status)`.
- **scanning:** `batches(batch_id UNIQUE, hub_id, manifest)`, `sheets(serial UNIQUE, sha256, image_key, status, responses)`, `review_tasks`, `quarantine`.
- **scoring:** `answer_keys(shift_id, version, status, entries jsonb)`, `objections(candidate_id, question_no, status, UNIQUE(...))`, `sheet_scores(sheet_id, key_version_id, raw_quarter_marks, correct, wrong, blank, UNIQUE(sheet_id, key_version_id))`, `normalisations(version, per_shift jsonb, overall jsonb, input_hash)`, `revisions(no, reason, normalisation_version, merit_hash, visible_from, status)`, `results(revision_no, candidate_id, raw, normalised, rank, selection)`.
- **notifications:** `intents(id, candidate_id, kind, ref, UNIQUE(candidate_id, kind, ref))`, `attempts(intent_id, channel, status, vendor_msg_id, UNIQUE(intent_id, channel))`, `dept_deliveries(dept_id, seq, status, attempts)`.

---

## 10. Scale-down and numbers we will report

- **Demo data (default):** 20,000 applicants, 30 districts, 60 centres (40–400 seats per shift, a share on the ground floor), 3 shifts, 40 departments with ~70 vacancies in total, 150-question papers. A `SCALE` setting raises it.
- **Scenario-specific data:** S3 creates a centre with 900 candidates; S11 rescoring and S13 SMS run at the largest size the laptop handles in a few minutes (target 50k–100k).
- **Full-scale proof without the full stack:** allocation and normalisation for 9 lakh synthetic candidates run in-process in a benchmark test (expected: seconds).
- **Load test:** k6 ramps result lookups until p95 latency or errors break a threshold; we report requests/s, p50/p95/p99, and what saturates first (likely Node CPU, then Postgres connections when the cache is cold). operations.md turns that into a sizing for 20 lakh lookups in the first hour (~555/s average, plan for ~10× bursts).

---

## 11. Testing

| Layer | What | Tool |
|---|---|---|
| Unit | Domain functions: allocation, scoring, multi-answer, dropped questions, normalisation rounding, merit ties, selection | vitest |
| Property | I2 + I3 (random applicants, centres, cancellations), I4 (random uploads, duplicates, breaks, resumes, worker crashes), I1 (random callback/status/time-out orders) | fast-check |
| Integration | Each service against real Postgres and Redis in compose | vitest + supertest |
| Scenario | Runner: arrange via public APIs → inject faults (simulator switches, worker fault flags such as "crash after N items", optional `docker kill`) → wait for convergence → scenario checks → **all invariants**. Seeded PRNG so runs repeat | `tools/runner`, also wrapped as vitest tests |
| Load | Result lookups | k6 |

---

## 12. Schedule (IST)

Assumes approval by about 18:00 Saturday and that this session keeps running. Git commits at every step (the reviewers read the history).

| When | Work | Checkpoint |
|---|---|---|
| Sat 18:00–19:30 | Repo, compose (postgres, redis, minio, nginx), one Dockerfile, platform library (outbox, relay, consumer, inbox, jobs, clock, trace, auth, faults), contracts | `docker compose up` healthy; an event goes outbox → ev. queue → consumer |
| Sat 19:30–21:00 | Domain library + unit and property tests (allocation, scoring, normalisation, merit, selection) | Tests green |
| Sat 21:00–00:00 | registration, payments + gateway simulator (**S1**); exam-ops + allocation-worker (**S2**); seed | S1, S2 pass in the runner |
| Sun 00:00–03:00 | admit-cards + worker (**S4**, S5, S3 card side); scanning + hub simulator + scan-worker (**S7**, S16) | S4, S7 pass |
| Sun 03:00–06:00 | scoring: keys, objections (S9), rescoring saga (**S10**, S11), normalisation, revisions, publication | **Minimum level reached** |
| Sun 06:00–08:30 | public-query read model (S12), notifications + SMS/WhatsApp simulators (S13, S3 notify), department webhooks (S14) | Strong scenarios pass |
| Sun 08:30–10:30 | Runner for all built scenarios, invariant report, property tests, load test | Honest pass/fail table |
| Sun 10:30–12:00 | UI (section 13) | Demo path clickable |
| Sun 12:00–13:00 | Docs: README, solution.md, openapi.yaml, events.md, operations.md | Docs complete |
| Sun 13:00–13:45 | **Walkthrough for you**: outbox and inbox, the allocator, the rescoring saga, publication gate, so you can explain and change them live | You can answer "why is this here?" |
| **Sun 14:00** | **Feature freeze.** Fresh-clone test from an empty folder | One command works |
| Sun 14:00–15:30 | **You record the video** (I will write a 3-minute script: architecture → one candidate end to end → scenario 4 or 11 with a worker killed → invariants green) | Video link |
| Sun 16:30 | Final push; open repo + video in a private window | Submit form before 17:00 |

**What I need from you before you step away tonight:** start Docker Desktop (installed, not running) and give it 8 GB of memory (this machine has ~14 GB); pick the GitHub account; allow the permissions the build needs (Docker, npm, git) so the session doesn't stall on a prompt overnight; be back by about 13:00 Sunday for the walkthrough, the fresh-clone check and the video. If the session stalls while you are away, the work resumes when you return; the tiers in section 8 decide what gets cut.

---

## 13. UI design

Design canvas (private to you until you share it): **https://claude.ai/artifact/CuwnWzTsBYYaax8PhwD5hD**

Look: "civic ledger": IBM Plex Sans for text and IBM Plex Mono for every ID, hash, version and trace ID; ink on paper-white; one cobalt accent; status colours that differ in lightness, not just hue. Plain and dense, because reviewers judge the core, not the screens.

| Screen | Role | What it proves |
|---|---|---|
| Candidate portal | candidate | Journey timeline (applied → paid → seat → admit card → objections → result); admit card status with queue position during generation; one fee, shown once |
| Result and revisions | candidate, helpdesk | Marks per revision; "why your marks changed" per question; traceability chips (sheet image hash, key version, normalisation version) |
| Controller console | controller | Allocation runs with input/output hashes and "re-run matches"; centre cancellation with impact preview; admit-card run progress; publication scheduler with the precondition checklist |
| Ops console | ops / reviewer | Shared clock (set / advance), queue depths and dead letters, simulator fault switches, live invariant board, trace timeline |
| Public QR check (phone) | anyone | Valid vs replaced card, masked details only |

Other screens (built plainly, not drawn): login with demo roles, application form, payment page, objection filing, expert key editor, manual sheet review, finance reconciliation, department selections and delivery log, helpdesk search.

---

## 14. Risks

| Risk | Mitigation |
|---|---|
| 24 hours is not enough for all 18 scenarios | Tiers in section 8; cut rule in section 4; honest table in the solution doc |
| ~25 containers on a laptop | One shared image; small Node heaps; memory limits in compose; Docker Desktop at 8 GB |
| Windows file mounts are slow and line endings bite | Code is copied into the image, no bind mounts; `.gitattributes` forces LF |
| Redis is a single point for broker and cache | Postgres is the record; outbox and sweepers re-publish; production splits cache and queue Redis and adds replicas (operations.md) |
| AI-written code you must explain live | Small, readable modules; each invariant has one obvious home; I will walk you through the core before the video |

---

## 15. Please confirm or change

1. **Broker:** BullMQ for events and jobs (my pick, one tool to explain), or Streams + BullMQ, or RabbitMQ.
2. **Ambition:** aim for Strong, stretch to Outstanding, report honestly.
3. **Dodo key:** not used; simulator only.
4. **Services:** the 8 + ops listed in 5.2 (fallback merges noted).
5. **GitHub:** which account owns the public repo and authors the commits (`gh` on this machine is signed in to two). Repo name `parikshahub`?
6. **Overnight:** are you around to unblock prompts, or should I front-load everything that needs you?
7. **Video:** you record it; I write the script and set up the demo state.
