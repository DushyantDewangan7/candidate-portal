# ParikshaHub Implementation Plan (tasks)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build ParikshaHub, an event-driven exam platform (application → fee → allocation → admit card → scanning → scoring → objections → publication → notifications) whose invariants hold under retries, crashes and reordering, runnable with one `docker compose up`.

**Architecture:** 8 Express services + ops, each owning a Postgres database, talking only through events (transactional outbox → BullMQ `ev.<service>` queues → inbox-deduped handlers) and BullMQ job queues for workers. Pure domain logic (allocation, scoring, normalisation, merit) lives in one side-effect-free package. Read side (`public-query`) serves lookups from its own tables + Redis.

**Tech Stack:** Node 22, TypeScript (run with `tsx`, ESM), Express 4, Drizzle ORM + drizzle-kit, PostgreSQL 16, Redis 7 + BullMQ 5, MinIO, zod, pino, pdfkit, qrcode, vitest, fast-check, supertest, React 18 + Vite, k6.

**Spec:** `docs/plan/implementation-plan.md` (decisions C1–C19, invariants I1–I10, scenarios S1–S18 referenced below by those IDs).

## Global Constraints

- Only Docker is required on the reviewer machine; every command runs through `docker compose`.
- No service connects to another service's database. Each has its own DB + user: `registration, payments, examops, admitcards, scanning, scoring, notifications, publicquery`.
- Every state change that other services must learn about writes an outbox row **in the same transaction** (`appendEvent(tx, …)`). Never publish to Redis directly from a request handler.
- Every event handler is idempotent via the inbox table and tolerates out-of-order delivery using `aggregateVersion`.
- Money is integer paise. Marks are integer **quarter-marks** (correct +4, wrong −1, blank 0, dropped +4). Normalised marks: population SD, round half away from zero to 2 dp.
- Time comes only from `clock.now()` (never `new Date()` / `Date.now()` in domain or service logic).
- Every log line, event envelope and job carries `traceId`.
- No real personal data, no secrets in the repo (dev-only JWT secret in compose is labelled as such). The Dodo key is never written anywhere.
- Ports: registration 4001, payments 4002, exam-ops 4003, admit-cards 4004, scanning 4005, scoring 4006, notifications 4007, public-query 4008, ops 4009; sims: payment-gateway 4101, sms 4102, whatsapp 4103, department 4104, hub 4105; web (nginx) 8080; postgres 5432; redis 6379; minio 9000/9001.
- UI theme: "public register" (paper #F6F3EA, ink #1A1A17, green #0E4D32, Source Serif 4 / Source Sans 3 / IBM Plex Mono, square corners, stamp-style statuses, ruled sections). No pills, no tinted cards, no dark top bar.

## Review Focus

1. Same gateway callback delivered concurrently on two connections (not just sequentially) → exactly one ledger CHARGE row. Test in Task 5 (`concurrent duplicate callbacks charge once`).
2. Worker killed after writing a PDF to S3 but before marking the task done → re-run overwrites the same key, card count unchanged. Test in Task 7 (`rerun after partial write creates no duplicate card`).
3. Event for an older aggregate version arriving after a newer one (e.g. SeatAssigned v1 after v2) → ignored. Test in Task 7 (`stale SeatAssigned is ignored`).
4. Result lookup one second before `visibleFrom` with a warm cache → 404 "not yet published", one second after → result. Test in Task 10 (`not visible before the minute even when cached`).
5. Candidate A requests candidate B's admit card / sheet / result with a valid candidate token → 403. Tests in Tasks 7, 8, 10 (`other candidate is forbidden`).

---

## File structure (locked)

```
package.json                    # npm workspaces
tsconfig.base.json
Dockerfile                      # one image: all services, workers, sims, tools
docker-compose.yml
infra/postgres/init.sql         # 8 databases + users
infra/nginx/nginx.conf
packages/platform/src/
  index.ts  config.ts  logger.ts  trace.ts  clock.ts  db.ts  outbox.ts  consumer.ts
  jobs.ts  faults.ts  s3.ts  auth.ts  http.ts  invariants.ts  hash.ts  rng.ts
packages/contracts/src/
  index.ts  envelope.ts  events.ts  subscriptions.ts  queues.ts  roles.ts
packages/domain/src/
  index.ts  allocation.ts  scoring.ts  normalisation.ts  merit.ts  explain.ts
services/<svc>/
  src/main.ts  src/schema.ts  src/api.ts  src/handlers.ts  src/invariants.ts  [src/worker.ts]
  drizzle/ (generated SQL)  drizzle.config.ts  test/*.test.ts
simulators/<sim>/src/main.ts
tools/seed/src/main.ts
tools/runner/src/{cli.ts, client.ts, invariants.ts, scenarios/s01-payment.ts …}
tools/load/results-lookup.js    # k6
web/ (Vite React app)
```

---

### Task 1: Monorepo, image and infrastructure

**Files:** Create root `package.json`, `tsconfig.base.json`, `.gitignore`, `.gitattributes`, `.dockerignore`, `Dockerfile`, `docker-compose.yml` (infra only for now), `infra/postgres/init.sql`.

**Interfaces:**
- Produces: workspace package names `@ph/platform`, `@ph/contracts`, `@ph/domain` (each `"main": "src/index.ts"`, `"type": "module"`); env vars `DATABASE_URL`, `REDIS_URL`, `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `JWT_SECRET`, `SERVICE_NAME`, `PORT`.

- [ ] **Step 1:** `git init`, write the files. `init.sql` creates DB `<name>` owned by user `<name>` (password `<name>_pw`, dev only) for each of the 8 names, and revokes `CONNECT` on each from `PUBLIC`.
- [ ] **Step 2:** Run `docker compose up -d postgres redis minio minio-init`. Expected: all healthy; `psql -U payments -d registration` fails with permission denied (isolation proven).
- [ ] **Step 3:** Commit `chore: monorepo skeleton and local infrastructure`.

### Task 2: Platform library

**Files:** `packages/platform/src/*`, `packages/platform/test/{outbox.test.ts, clock.test.ts, worker-crash.test.ts}`.

**Interfaces (Produces):**
- `clock.now(): Date`, `clock.set(iso: string)`, `clock.advance(ms: number)`, `clock.freeze()`, `clock.reset()`; state in Redis key `ph:clock` = `{offsetMs:number, frozenAt:string|null}`, cached 500 ms.
- `trace`: `runWithTrace<T>(traceId: string, fn: () => T): T`, `currentTraceId(): string`, `newTraceId(): string` (`tr_` + 12 base32 chars), `recordSpan(name: string, detail?: object): void` (RPUSH `trace:<id>`, LTRIM to 500, EXPIRE 7 d).
- `createLogger(service: string)`: pino; every line includes `traceId` from context.
- `createDb(url: string)` → `{ db: NodePgDatabase, pool: Pool }`; `migrate(db, folder: string)`.
- `outboxTable`, `inboxTable` (drizzle `pgTable`s every service re-exports from its `schema.ts`): outbox(`seq bigserial pk, id uuid unique, type text, version int, aggregate_id text, aggregate_version int, payload jsonb, trace_id text, causation_id text, occurred_at timestamptz, published_at timestamptz null`), inbox(`event_id uuid pk, type text, processed_at timestamptz`).
- `appendEvent(tx, e: { type: EventType; version?: number; aggregateId: string; aggregateVersion?: number; payload: unknown; causationId?: string }): Promise<EventEnvelope>`.
- `startOutboxRelay(opts: { db; service: ServiceName; logger }): () => Promise<void>` (stop fn). Polls every 200 ms; batch 500; `FOR UPDATE SKIP LOCKED`; for each row, `queue('ev.'+sub).add(type, envelope, { jobId: envelope.id, attempts: 5, backoff: {type:'exponential', delay: 1000}, removeOnComplete: 10000, removeOnFail: false })` for each `sub` in `subscriptions[type]`.
- `feedRouter(db): Router` → `GET /internal/feed?after=<seq>&limit=<n≤1000>` returns `{ events: EventEnvelope[], nextAfter: number }`.
- `startEventConsumer(opts: { db; service: ServiceName; handlers: Partial<Record<EventType, (e: EventEnvelope, tx) => Promise<void>>>; concurrency?: number; logger }): Worker`. In one transaction: `INSERT INTO inbox … ON CONFLICT DO NOTHING RETURNING`; none returned → skip; else upcast to latest known version and run handler. Unknown type → log + complete.
- `queue(name: string): Queue` (cached), `startWorker<T>(name: string, fn: (job: Job<T>) => Promise<unknown>, opts?: { concurrency?: number; limiter?: {max:number; duration:number}; component?: string }): Worker`. Wraps fn with trace context from `job.data.traceId` and `faults.maybeCrash(component)`.
- `faults.get(component: string): Promise<Record<string, string|number|boolean>>` (Redis hash `ph:faults:<component>`, cached 1 s), `faults.set(component, values)`, `faults.maybeCrash(component)`: if `crashAfter` = n and the per-process counter reaches n → `process.exit(137)`.
- `s3`: `putObject(bucket, key, body: Buffer|string, contentType)`, `getObject(bucket, key): Promise<Buffer>`, `presignGet(bucket, key, ttlSec=300): Promise<string>`. Buckets: `photos`, `sheets`, `admit-cards`, `results`.
- `auth`: `signToken(claims: { sub: string; role: Role; candidateId?: string; departmentId?: string }, ttl='12h'): string`, `requireAuth(...roles: Role[]): RequestHandler` → `req.user`.
- `createApp(service): Express` (json 5 MB, trace middleware reading/setting `x-trace-id`, `/health`, zod → 400, `HttpError(status, code, message)` → status). `startHttp(app, port)`.
- `invariantsRouter(check: () => Promise<InvariantResult[]>)` → `GET /internal/invariants`; `InvariantResult = { id: string; name: string; ok: boolean; detail?: string }`.
- `sha256(data: Buffer|string): string`, `stableStringify(v: unknown): string`, `mulberry32(seed: number): () => number`.

- [ ] **Step 1: Write failing tests**
  - `outbox.test.ts › event appended in a rolled-back transaction is never delivered` (append in tx, throw, wait 1 s, handler call count 0).
  - `outbox.test.ts › duplicate delivery runs the handler once` (publish same envelope twice via relay + manual `queue.add` with new jobId → handler count 1).
  - `clock.test.ts › advance moves now() for every reader` (set offset 3_600_000 → `now()` ≥ real + 3_599_000 within 600 ms).
  - `worker-crash.test.ts › job of a killed worker is retried by another` (child process with `crashAfter=1`, second worker completes job, `job.attemptsMade` ≥ 1).
- [ ] **Step 2:** Run `npx vitest run packages/platform` → FAIL (modules missing).
- [ ] **Step 3:** Implement the interfaces above.
- [ ] **Step 4:** Run again → PASS.
- [ ] **Step 5:** Commit `feat(platform): outbox, inbox consumer, jobs, clock, trace, faults`.

### Task 3: Contracts and domain

**Files:** `packages/contracts/src/*`, `packages/domain/src/*`, `packages/domain/test/{allocation,scoring,normalisation,merit,explain}.test.ts`.

**Interfaces (Produces):**
- `EventEnvelope<T> = { id; type; version; occurredAt; producer; aggregateId; aggregateVersion; traceId; causationId?; payload: T }`.
- `ServiceName = 'registration'|'payments'|'exam-ops'|'admit-cards'|'scanning'|'scoring'|'notifications'|'public-query'`.
- `Role = 'candidate'|'controller'|'finance'|'expert'|'hub'|'department'|'helpdesk'|'ops'|'invigilator'`.
- Event payloads (v1, zod schemas `schemas[type][version]`):
  - `ApplicationConfirmed { candidateId, name, dob, phone, hasWhatsapp, submittedAt, districtPrefs: [string,string,string], deptPrefs: string[], needsGroundFloor, needsScribe, photoKey, photoVersion, feeMode: 'PAID'|'WAIVED' }` → exam-ops, admit-cards, scoring, notifications
  - `PhotoUpdated { candidateId, photoKey, photoVersion }` → admit-cards
  - `FeePaid { candidateId, orderId, amountPaise, gatewayTxnId }` → registration
  - `ObjectionFeePaid { objectionId, candidateId, orderId }` → scoring
  - `RefundIssued { objectionId, candidateId, refundId, amountPaise }` → scoring
  - `SeatAssigned { candidateId, centreId, centreName, district, shiftId, seatNo, room, groundFloor, scribe, assignmentVersion, runId, reason: 'ALLOCATION'|'CENTRE_CANCELLED' }` (aggregateVersion = assignmentVersion) → admit-cards
  - `AllocationRunCompleted { runId, kind, inputHash, outputHash, assigned }` → (none; audit)
  - `AttendanceRecorded { centreId, shiftId, centreSeq, records: {candidateId, present}[] }` → scanning, scoring
  - `AdmitCardIssued { candidateId, cardId, version, pdfKey, centreId, centreName, shiftId, seatNo, room, maskedName, issuedAt }` → public-query, notifications
  - `AdmitCardRevoked { candidateId, cardId, version, reason }` → public-query
  - `AdmitCardRunProgress { runId, total, done }` → public-query
  - `SheetCaptured { sheetId, serial, candidateId, shiftId, responses, imageKey, sha256, source: 'MACHINE'|'MANUAL' }` → scoring
  - `SheetFlagged { sheetId, candidateId, reason: 'ABSENT_WITH_SHEET'|'CONFLICT'|'CORRUPT'|'NEEDS_REVIEW' }` → scoring
  - `ObjectionsDecided { decisions: { objectionId, candidateId, upheld }[] }` → payments
  - `ResultRevisionStaged { revisionNo, visibleFrom, reason, normalisationVersion, keyVersions: Record<shiftId, number>, meritHash, resultsObjectKey, count }` → public-query, notifications
  - `ResultRevisionDisarmed { revisionNo, reason }` → public-query, notifications
  - `SelectionChanged { revisionNo, departmentId, changes: { candidateId, from: string|null, to: string|null }[] }` → notifications
- `subscriptions: Record<EventType, ServiceName[]>` exactly as the arrows above. `upcasters: Record<EventType, Record<number, (p) => p>>` (empty in v1; S17 adds one).
- Queue names (`queues.ts`): `allocation.run`, `admit-card.urgent`, `admit-card.bulk`, `scan.read`, `scoring.chunk`, `notify.sms`, `notify.whatsapp`, `webhook.dept`, `payments.reconcile`.
- Domain:
  - `allocate(input: { candidates: AllocCandidate[]; seats: AllocSeat[] }): { assignments: Assignment[]; outsidePreference: string[]; inputHash: string; outputHash: string }`. `AllocCandidate = { id, submittedAt, districtPrefs: string[], needsGroundFloor, needsScribe }`, `AllocSeat = { id, centreId, district, shiftId, seatNo, groundFloor, scribeOk }`, `Assignment = { candidateId, seatId }`. Throws `InsufficientCapacityError` before assigning anything if seats < candidates.
  - `reallocate(input: { displaced: AllocCandidate[]; freeSeats: AllocSeat[]; previous: Record<candidateId, {district, shiftId}> }): { assignments; outsidePreference; outputHash }` (order of preference per C7).
  - `scoreSheet(responses: string, key: AnswerKeyEntries): { rawQ: number; correct: number; wrong: number; blank: number; dropped: number }`; `AnswerKeyEntries = { q: number; correct: string[]; dropped: boolean }[]`; responses char per question: `A–D`, `-` blank, `*` multiple marks (= wrong).
  - `computeNormalisation(rows: { shiftId: string; rawQ: number }[]): { perShift: Record<string, { mean: number; sd: number; n: number }>; overall: { mean; sd; n } }` (raw in marks = rawQ/4; population SD; throws if any shift sd = 0).
  - `normalise(rawQ: number, shiftId: string, p): number` (2 dp, half away from zero).
  - `rankMerit(rows: { candidateId; normalised; wrong; dob; }[]): { candidateId; rank }[]` (normalised desc, wrong asc, dob asc, candidateId asc).
  - `selectCandidates(ranked, prefs: Record<candidateId, string[]>, vacancies: Record<deptId, number>): Record<candidateId, string|null>`.
  - `explainKeyChange(responses: string, oldKey, newKey): { q; change: string; marked: string; beforeQ: number; afterQ: number }[]`.

- [ ] **Step 1: Write failing tests**
  - allocation: `no seat over capacity`, `every candidate gets exactly one seat`, `accessibility candidates all on ground floor even when they applied last`, `same input gives same outputHash`, `insufficient capacity throws before assigning`, `reallocate moves only displaced candidates`, fast-check property `random candidates and seats: capacity, uniqueness, determinism hold` (200 runs).
  - scoring: `correct +4 wrong -1 blank 0`, `dropped gives +4 to everyone incl. blank`, `multi-answer accepts any listed`, `multiple marks count as wrong`.
  - normalisation: brief formula on a 3-shift fixture with hand-computed expected 2-dp values; `0.005 rounds away from zero`; `sd 0 throws`.
  - merit: tie on normalised → fewer wrong wins; tie again → earlier dob wins; tie again → candidateId.
  - explain: the four rows of the UI fixture (Q17 +5Q, Q42 +5Q, Q88 +5Q, Q103 −5Q; total 118.50 → 121.00).
  - perf (skipped unless `FULL_SCALE=1`): allocate 900 000 candidates over 450 centres in < 20 s.
- [ ] **Step 2:** Run `npx vitest run packages/domain` → FAIL.
- [ ] **Step 3:** Implement. Allocation algorithm:
  ```
  sort candidates by (needsGroundFloor||needsScribe ? 0 : 1, submittedAt, id)
  index free seats by district → shift → centre (sorted by id); track remaining per (centre, shift)
  for each candidate: for district in prefs then fallback (all districts by code):
      pick the (centre, shift) in that district with the most remaining suitable seats
      (ties: centreId asc, shiftId asc); take its lowest suitable seatNo
      (accessible candidates need groundFloor, scribe needs scribeOk; others prefer non-ground seats first)
  inputHash = sha256(stableStringify(sorted input)); outputHash = sha256(stableStringify(assignments sorted by candidateId))
  ```
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(domain): deterministic allocation, scoring, normalisation, merit`.

### Task 4: registration service

**Files:** `services/registration/src/{main,schema,api,handlers,invariants}.ts`, `test/registration.test.ts`.
**Interfaces:**
- Consumes: `FeePaid`.
- Produces: `POST /auth/login {username,password} → {token, role}`; `POST /applications` (candidate token) `{name,dob,phone,hasWhatsapp,districtPrefs,deptPrefs,needsGroundFloor,needsScribe,waiverEligible}`; `PUT /applications/me/photo` (raw image body) → new `photoVersion`, emits `PhotoUpdated` if already confirmed; `GET /applications/me`. Emits `ApplicationConfirmed` once (waived at submit, or on `FeePaid`).
- [ ] Tests: `waived application confirms immediately`, `FeePaid twice confirms once (one ApplicationConfirmed in outbox)`, `photo update after confirm emits PhotoUpdated v+1`, `other candidate is forbidden`.
- [ ] Implement, run, commit `feat(registration): applications, photos, login`.

### Task 5: payments + payment-gateway simulator (S1, I1)

**Files:** `services/payments/src/*`, `simulators/payment-gateway/src/main.ts`, `test/payments.test.ts`.
**Interfaces:**
- Produces: `POST /orders {purpose:'EXAM_FEE'|'OBJECTION', ref?}` → reuses the active order for (candidate, purpose, ref); `POST /orders/:id/pay` → calls sim `/charge`; `POST /gateway/callback` (HMAC header `x-pgw-signature`); `GET /orders/me`; reconcile job on `payments.reconcile` every 60 s (clock) for orders `PENDING` older than 2 min → sim `GET /status/:orderId`. Emits `FeePaid`, `ObjectionFeePaid`, `RefundIssued`. Consumes `ObjectionsDecided` → one refund per upheld objection (`UNIQUE(objection_id)`), sim `POST /refund` with `Idempotency-Key: refund:<objectionId>`.
- Sim faults (`/_faults`): `timeoutFirst`, `duplicateCallback`, `lateCallbackMs`, `statusDisagrees`, `doubleCapture`.
- [ ] Tests: `timeout then two callbacks (one 1 h late via clock) charges once`, `concurrent duplicate callbacks charge once`, `status query confirms when callback never comes`, `double capture is auto-refunded`, `upheld objection refunded exactly once under duplicate ObjectionsDecided`.
- [ ] Implement, run, commit.

### Task 6: exam-ops + allocation-worker (S2, S3, S15)

**Interfaces:** Consumes `ApplicationConfirmed` (candidate projection). Produces: `POST /centres` (seed), `POST /allocation/runs` → job `allocation.run`; `GET /allocation/runs`; `POST /centres/:id/cancel {reason}` → reallocation job; `POST /attendance {centreId, shiftId, centreSeq, records}` (highest `centreSeq` wins per centre+shift); seats table with `UNIQUE(candidate_id)`. Emits `SeatAssigned` (only when a candidate's seat changes), `AllocationRunCompleted`, `AttendanceRecorded`.
- [ ] Tests: `run twice → identical outputHash and zero SeatAssigned on the second`, `cancel centre moves only its candidates`, `attendance seq 3 then seq 2 keeps seq 3`.

### Task 7: admit-cards + admit-card-worker (S4, S5, S6, I8)

**Interfaces:** Consumes `ApplicationConfirmed`, `PhotoUpdated`, `SeatAssigned`. Card = `(candidate_id, version)` unique; PDF key `admit-cards/<candidateId>/v<version>.pdf`; QR = `<WEB_URL>/verify/<cardId>.<hmac>`. Produces: `POST /runs` (bulk: tasks rows + chunk jobs of 200 on `admit-card.bulk`), `GET /runs/:id`, `GET /cards/me` (status + presigned URL), invariants `no gaps`, `no duplicate versions`. Photo/seat change after issue → revoke old version (`AdmitCardRevoked`) + single job on `admit-card.urgent`. Emits `AdmitCardIssued`, `AdmitCardRevoked`, `AdmitCardRunProgress` (every chunk).
- [ ] Tests: `killed worker mid-run → all cards, no duplicates`, `rerun after partial write creates no duplicate card`, `photo update regenerates only that card via urgent queue`, `stale SeatAssigned is ignored`, `other candidate is forbidden`.

### Task 8: scanning + hub simulator + scan-worker (S7, S8, S15, S16, I4)

**Interfaces:** `POST /batches {batchId, hubId, sheets:[{serial, sha256}]}` (idempotent), `PUT /batches/:batchId/sheets/:serial` (body = image; sha must match manifest; same serial+sha → 200 no-op; different sha → `CONFLICT` flag), `GET /batches/:id/missing`, `GET /review` + `POST /review/:sheetId {responses}` (manual), `GET /sheets/me` (candidate's own image, presigned). Images are SVG with `<metadata id="omr">{"serial","candidateId","shiftId","responses","readable":bool}</metadata>`; worker parses; unparseable → quarantine + alert after 3 attempts; `readable:false` → review queue. Consumes `AttendanceRecorded` → absent + sheet → `SheetFlagged(ABSENT_WITH_SHEET)`. Hub sim: `POST /run {sheets, breakAtPct, duplicateBatch}`.
- [ ] Tests: `broken upload resumes with only missing sheets`, `same batch twice stores each sheet once`, `corrupt image quarantined and next sheet processed`, `absent candidate's sheet flagged not captured`.

### Task 9: scoring + scoring-worker (S9, S10, S11, S14, S18, I5–I7)

**Interfaces:** `POST /keys {shiftId, entries, status}` (expert), `POST /objections {questionNo, claim}` (candidate; requires paid via `ObjectionFeePaid`), `POST /keys/:shiftId/finalise` → computes verdicts → `ObjectionsDecided`, starts rescoring saga (chunks of 1000 on `scoring.chunk`, idempotent upsert on `(sheet_id, key_version_id)`), then normalisation version, then staging. `POST /revisions {visibleFrom, reason}` → precondition check (I6) → writes results JSONL to S3 `results/rev-<n>.jsonl`, emits `ResultRevisionStaged`; scheduler re-checks each second until `visibleFrom` and emits `ResultRevisionDisarmed` if a check fails. `POST /normalisations/:version/correct` → new revision with reason (S14) + `SelectionChanged` per affected department. `POST /merit/rebuild` → replays own outbox, compares `meritHash` (S18). `GET /results/me/explain`.
- [ ] Tests: `revised key rescoring touches every sheet once`, `crash mid-rescore completes with identical totals`, `publish refused while a sheet is in review`, `correction creates revision n+1 with diff`, `rebuilt merit hash equals published`.

### Task 10: public-query (S6, S12, I6, I8, I10)

**Interfaces:** Consumes `AdmitCard*`, `ResultRevisionStaged/Disarmed`. `GET /cards/:candidateId/status` (candidate self), `GET /verify/:token` (public, masked), `POST /results/lookup {rollNo, dob}` (rate-limited, cached in Redis, visible only if armed and `clock.now() >= visibleFrom`), `GET /results/me/revisions`. `POST /internal/rebuild` (truncate, replay feeds of scoring + admit-cards).
- [ ] Tests: `not visible before the minute even when cached`, `visible to all at the minute`, `lookups work with scoring down`, `replaced card verifies as REPLACED`, `other candidate is forbidden`.

### Task 11: notifications + SMS / WhatsApp / department simulators (S3 notify, S13, S14, I9)

**Interfaces:** Consumes `ApplicationConfirmed` (contacts), `AdmitCardIssued`, `ResultRevisionStaged/Disarmed`, `SelectionChanged`. Intent `UNIQUE(candidate_id, kind, ref)`; attempt `UNIQUE(intent_id, channel)`. Result intents released at `visibleFrom`. SMS queue limiter 100/s; DLR webhooks `POST /dlr/sms|whatsapp`; sweeper: SMS without DLR after 10 min (clock) → WhatsApp attempt; WhatsApp without DLR after 30 min → `EXHAUSTED` (shown in portal). Department deliveries: per-department `seq`, HMAC-SHA256 header `x-ph-signature: t=<unix>,v1=<hex>` over `t.body`, back-off 1 min ×2 up to 1 h for 7 days; `GET /departments/me/events?after=seq` pull feed. Sims: SMS (`rate`, `dropRate`), WhatsApp (`receiptDelayMs`), department (`down`, verifies signature, records seq gaps).
- [ ] Tests: `2% dropped SMS reach candidates via WhatsApp, no channel twice`, `department down for a day receives every change in order`, `bad signature rejected by department sim`.

### Task 12: ops service
`GET/POST /clock`, `GET /queues` (counts per queue), `GET /dead-letters`, `POST /dead-letters/:queue/:id/retry`, `GET/POST /faults/:component`, `GET /traces/:id`, `GET /invariants` (fans out to every service). Test: `invariants aggregates all services`.

### Task 13: compose wiring, seed, nginx
All services/workers/sims in `docker-compose.yml` with healthchecks; `seed` one-shot (demo users per role, 20 000 applicants, 60 centres, 40 departments, keys); nginx routes `/api/<svc>/` → service. Verify `docker compose up --build` from clean volumes reaches "seed done" and `GET /api/ops/invariants` all ok.

### Task 14: scenario runner, invariant checker, property tests, load test
`tools/runner` CLI: `scenario <n|all> --seed <int>`, `invariants`; each scenario module exports `{ id, title, run(ctx) }`; `ctx` has seeded rng, API client with trace IDs, `faults.set`, `clock.advance`, `waitFor(predicate, timeoutMs)`. After each scenario: `checkInvariants()` must be all ok. vitest wrapper runs every implemented scenario. k6 script ramps `POST /api/public-query/results/lookup` 50 → 2000 VUs; record RPS, p95, errors.

### Task 15: Web UI (public-register theme)
Routes: `/login`, `/candidate` (overview), `/candidate/apply`, `/candidate/result`, `/verify/:token`, `/results` (public lookup), `/staff/controller`, `/staff/expert`, `/staff/review`, `/staff/finance`, `/staff/department`, `/staff/helpdesk`, `/staff/ops`. Plain fetch client with token; polling for live status.

### Task 16: Documents
`README.md`, `docs/solution.md` (from implementation-plan sections 2–4, 7–8 + scenario pass table + AI usage), `docs/openapi.yaml`, `docs/events.md` (generated from contracts + subscriptions + retry rules + signature verification), `docs/operations.md` (numbers from load test and runs).
