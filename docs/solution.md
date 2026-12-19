# ParikshaHub: solution

ParikshaHub runs the Saptagiri State Recruitment Board's exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications. This document covers what I understood the board needs, where the people we heard from disagree and what I decided, how the system is built and why, what works and what does not.

Everything runs locally with one command (`docker compose up --build`, see the README). Per the hiring team's update, there is no public deployment and the build is scaled down (10,000 demo candidates by default); the pure algorithms are also run at the full 9 lakh scale in tests.

---

## 1. Requirements I derived

The brief gives facts and quotes, not requirements. These are the requirements I took from them.

| Who | What they said | Requirement | Invariant / scenario |
|---|---|---|---|
| Chairman | A published result must never be wrong; live at the exact minute for everyone; corrections visible and explained | Hard publication preconditions; results staged before the minute but invisible until it; immutable numbered revisions with a reason and a per-candidate diff | I6, I7, S12, S14 |
| Controller | No centre over capacity; ground floor and scribes; fair; same result on re-run; centres cancel 3 days before | Seats are rows; accessibility first; total ordering; input and output hashes; minimum-disturbance reallocation | I2, I3, S2, S3 |
| Finance | Gateway times out and repeats callbacks; fee once; ₹100 per objection, refunded once if upheld | One fee order per applicant reused on retry; callbacks deduplicated; status query decides; refund unique per objection | I1, S1, S9 |
| Scanning agency | 2 lakh images a night over poor networks; broken and repeated uploads; unreadable sheets | Manifest first, sheet-by-sheet idempotent upload, resume from "missing"; human review queue; corrupt images quarantined | I4, S7, S8, S16 |
| Subject experts | Provisional key, objections, revised key; multiple correct answers; dropped questions | Answer keys as versioned data; `{correct:[…], dropped}` per question; rescoring saga | I5, S10 |
| IT cell | 20 lakh visitors in the first hour; SMS 100/s with 2% silent loss; WhatsApp costlier, late receipts | Read side independent of scoring; rate-limited SMS; delivery time-out then the other channel; never twice on one channel | I9, S12, S13 |
| Departments | Know at once if a selection changes, even if our server was down | Signed webhooks, ordered per department, retried for 7 days, plus a pull feed to catch up | S14 |
| Helpdesk | Where is my admit card? Why did my marks change? | Card status with progress; per-question explanation between provisional and final key; revision history | S6, S10 |

## 2. Conflicts and open questions: what I decided

| # | Conflict or gap | Decision | Why |
|---|---|---|---|
| C1 | **SMS cap vs the 30-minute target.** 100 SMS/s × 1,800 s = 1.8 lakh, not 9 lakh | WhatsApp for every candidate who has it, SMS for the rest at the cap, each the fallback of the other. Result lookup is always available, so a late message never blocks anyone | One channel cannot meet the target; this is the cheapest mix that can |
| C2 | **"QR anyone can check" vs "no one sees another candidate's details or photo"** | The public check shows valid/replaced/withdrawn, roll number, masked name, centre, shift, seat, card version. Never photo, date of birth or phone. The photo match is against the printed card | Verification without disclosure |
| C3 | **"By preference then application time" vs "accessibility needs must be met"** | Candidates with accessibility needs are seated first (by application time), then everyone else | "Must" is a hard constraint; the ordering is a fairness rule inside it |
| C4 | Nobody fits in any of a candidate's 3 districts | Other districts in district-code order, flagged `outsidePreference`. If seats < candidates the run fails before writing anything | Exactly one seat beats preferences; never a silent drop |
| C5 | **"Re-run gives the same result" vs centres cancelling** | Determinism is over an input snapshot (hash stored per run). A cancellation is a separate, also deterministic reallocation that moves only the affected candidates | Otherwise one cancellation would reshuffle everyone |
| C6 | Which shift does a candidate sit? | The allocator assigns it, balancing load | Unspecified; balancing leaves spare seats everywhere |
| C7 | Where do a cancelled centre's candidates go? | Same district and shift → same district other shift → next preferred district → fallback; accessibility first; nobody else moves | Minimum disturbance |
| C8 | **"Never wrong" vs "exactly on the minute"** | Preconditions are checked when staging and re-checked every second until the minute; a failure disarms the revision (nothing is published, ops is alerted). At the minute the read side flips by the clock alone, so it goes live even if scoring is down | Late beats wrong; and the minute must not depend on scoring being up |
| C9 | When must scoring wait for manual review? | Per-sheet scoring never waits. **Normalisation waits** until every sheet of every shift is resolved (scored, reviewed, or excluded), because the means and SDs depend on all of them | The statistics are the only step that needs every sheet |
| C10 | Normalisation details | Population SD; overall mean and SD over all candidates pooled; round half away from zero to 2 dp; raw marks as integer quarter-marks; SD = 0 blocks and alerts | Removes ambiguity and float drift |
| C11 | Ties can survive both tie-breakers | Normalised desc → wrong answers asc → date of birth asc → application number asc | A total order is needed for determinism |
| C12 | How merit becomes selections for 40 departments | Each candidate ranks up to 3 departments; walking the merit list, each gets their highest-preferred department with a vacancy. Reservation categories are out of scope | Unspecified; simplest fair, deterministic rule |
| C13 | What "objection upheld" means | Per question: if the final key changes or drops question q, every paid objection on q is upheld and refunded once | The revision is per question |
| C14 | Callback and status query disagree | A callback only triggers a status query; the order is paid when the status query confirms. Pending orders are re-queried with back-off. A second capture is auto-refunded. A late callback on a paid order is a no-op | The status query is the authoritative read |
| C15 | Attendance arrives late and out of order | The centre's own sequence number wins, not arrival order. A sheet for an absent candidate is flagged and not scored, even if it was captured before the attendance arrived | Arrival order means nothing for offline centres |
| C16 | Helpdesk needs data vs privacy | Helpdesk sees statuses and explanations, never photos or sheets | Least privilege |
| C17 | Same sheet serial uploaded with a different image | Never overwritten: flagged as a conflict for review | "No sheet lost" includes not silently replaced |
| C18 | A correction removes someone's selection | The old selection shows as withdrawn; the candidate and the affected departments are notified once per revision | Invariants 7 and 8 |
| C19 | "Time can be told" | One shared clock (offset or frozen) in Redis that every process reads; ops and tests set and advance it | Publication minutes, time-outs and back-offs become testable |

## 3. Architecture

```mermaid
flowchart LR
  subgraph Edge
    WEB[nginx: React app + /api gateway]
  end
  subgraph Services["Services (each owns one Postgres database)"]
    REG[registration]
    PAY[payments]
    EXO[exam-ops]
    ADM[admit-cards]
    SCN[scanning]
    SCO[scoring]
    NOT[notifications]
    PQ[public-query: read models]
    OPS[ops: no data]
  end
  subgraph Workers["Workers (BullMQ, scale independently)"]
    PW[payments-worker]
    AW[allocation-worker]
    CW[admit-card-worker]
    SW[scan-worker]
    KW[scoring-worker]
    SMSW[sms-worker]
    WAW[whatsapp-worker]
    WHW[webhook-worker]
  end
  subgraph Sims["Simulators (fault switches)"]
    PGW[payment gateway]
    SMS[SMS vendor]
    WA[WhatsApp vendor]
    HUB[scanning hub]
    DEP[department endpoint]
  end
  PG[(PostgreSQL x8 databases)]
  R[(Redis: queues, cache, clock, faults, traces)]
  S3[(SeaweedFS S3: photos, sheets, admit cards, result files)]
  WEB --> Services
  HUB --> SCN
  PAY <--> PGW
  SMSW --> SMS
  WAW --> WA
  WHW --> DEP
  Services -- "outbox relay → ev.&lt;service&gt; queues" --> R
  R -- "inbox-deduplicated handlers" --> Services
  Services -- "job queues" --> R --> Workers
  Services --- PG
  Workers --- PG
  REG & ADM & SCN & SCO & PQ --- S3
```

### Services and workers

| Service | Owns | Why it is its own service |
|---|---|---|
| registration | logins, applications, photos | The candidate's identity and application; confirms each application exactly once |
| payments | orders, attempts, gateway transactions, ledger, refunds | Money has its own invariant (I1) and its own failure modes (gateway) |
| exam-ops | centres, physical seats, allocation runs, attendance | Seats (I2, I3) and the controller's decisions |
| admit-cards | card versions, PDFs, bulk runs | CPU-heavy PDF work and the 9 lakh downloads have their own scaling |
| scanning | batches, sheets, images, review queue, quarantine | The night-time ingest with poor networks (I4) |
| scoring | answer keys, objections, scores, normalisations, revisions, selections | The marks (I5–I7): versioned inputs, immutable outputs |
| notifications | contacts, intents, attempts per channel, department deliveries | Vendors with rate limits and silent loss (I9) |
| public-query | read models for card status, QR checks, result lookups | Result day must not depend on the write side being up |
| ops | nothing | Operator controls: clock, faults, queues, traces, invariant report |

| Worker | Queue(s) | Scales because |
|---|---|---|
| payments-worker | payments.reconcile | status queries and refunds wait on the gateway |
| allocation-worker | allocation.run | one at a time (advisory lock); CPU for seconds |
| admit-card-worker | admit-card.urgent, admit-card.bulk | PDF rendering is CPU-bound; urgent has reserved slots |
| scan-worker | scan.read | one job per sheet image |
| scoring-worker | scoring.chunk | 1,000-sheet chunks for rescoring |
| sms-worker, whatsapp-worker | notify.sms, notify.whatsapp | vendor rate limits; separate so one vendor's slowness doesn't hold the other |
| webhook-worker | webhook.dept | slow or down department endpoints |

## 4. Decision records

**ADR-1. BullMQ on Redis for events and jobs.** Redis is required anyway; BullMQ gives retries with back-off, delayed retries, priorities, a global rate limiter, stalled-job recovery when a worker is killed, and a failed set as dead letters, for events and jobs alike. Events are fanned out by the producer's outbox relay into one `ev.<service>` queue per subscriber (like a topic fanned out to per-subscriber queues). Considered: Redis Streams + BullMQ (true pub/sub but ~150 lines of hand-written consumer-group and dead-letter code), RabbitMQ (one more component; back-off and rate limiting by hand), Kafka (overkill here). Redis loses up to a second on a crash; that is covered by ADR-2.

**ADR-2. Transactional outbox and inbox.** A service writes its state change and its event in one Postgres transaction; a relay publishes later. Consumers apply each event in one transaction that starts by inserting the event id into an inbox. So state and announcements never disagree, duplicates apply once, crashes roll back cleanly, and the outbox is the service's permanent history (served at `/internal/feed` for rebuilds).

**ADR-3. Seats are rows.** Every physical seat in every shift is a row; allocation claims seat rows; `UNIQUE(candidate_id)`. Overfilling a centre is impossible by construction rather than by checking.

**ADR-4. Deterministic allocation with hashes.** Allocation is a pure function with a total order on its input; each run stores the hash of its input and output. A re-run on the same data produces the same output hash and changes no seat (and emits no events).

**ADR-5. Marks as integer quarter-marks.** +4 / −1 / 0 and +4 for a dropped question. Raw marks are exact; only normalisation uses floats, rounded once, half away from zero.

**ADR-6. Stage, arm, and let the clock flip it.** Scoring stages a revision before its minute (precondition checked, file written, event sent); public-query loads it but serves it only when `clock.now() >= visibleFrom`. Scoring re-checks every second and disarms if anything changes. At the minute, nothing needs to happen on the write side, so the result goes live for everyone at once even if scoring is down.

**ADR-7. Result files by reference.** A revision's results are written as JSONL to object storage; the event carries the key and a hash (claim check). Events stay small at 9 lakh rows.

**ADR-8. One shared clock.** All services read time from Redis (`real time + offset` or frozen). Tests and the runner move it, so "an hour late", "10 minutes without a delivery receipt" and "the publication minute" take seconds to test.

**ADR-9. SeaweedFS as the S3 store.** MinIO's container images are no longer pullable (Docker Hub and quay deny access as of Dec 2026). SeaweedFS speaks the same S3 API.

**ADR-10. Simulated OMR.** Sheet images are SVGs that draw the bubble grid (so a person can review them) and embed the marks as metadata the scan-worker parses. Real optical recognition is out of scope; everything around it (upload, dedupe, review, quarantine, attendance) is real.

**ADR-11. One image, `tsx` at runtime.** Every Node process runs from one image with a different command: one build, no compile step to drift from the source.

**ADR-12. Drizzle with SQL migrations per service.** Each service has its own schema file and generated migrations, applied at start-up under an advisory lock so replicas can start together.

**ADR-13. Dodo Payments test mode as an optional second gateway.** The payments service talks to a `GatewayClient` (charge, status, refund). The simulator stays the default because the brief asks for injectable failures and a reviewer needs no keys. Dodo (hosted checkout) is selected with `PAYMENT_GATEWAY=dodo` and a key from a git-ignored `.env`. Its adapter maps "charge" to opening a checkout session for the attempt (idempotency key = attempt id) and "status" to `GET /checkouts/{id}` then `GET /payments/{id}`; only a `succeeded` payment is a capture, and an unpaid or declined session stays pending until it expires (the candidate can retry on the same page). Because settlement still goes through `reconcileOrder`, every money rule (one charge per order, duplicate captures refunded, refunds exactly once) is the same code for both gateways. Webhooks are hints, verified with Standard Webhooks signatures.

## 5. Invariants: how each is enforced

| # | Invariant | Enforced by | Proved by |
|---|---|---|---|
| I1 | Fee charged once; upheld objection refunded once | One order per (candidate, purpose, ref); unique gateway txn id; at most one CHARGE per order; conditional state updates; double capture auto-refunded; `UNIQUE(objection_id)` on refunds + idempotency key at the gateway | payments tests incl. a property test over random callback/status/timeout interleavings; S1, S9 |
| I2 | No centre-shift over capacity | Seats are rows | exam-ops property test; S2, S3 |
| I3 | Exactly one seat; re-run identical | `UNIQUE(candidate_id)`; pure allocator; hashes | domain property tests (200 random worlds); S2 |
| I4 | No sheet lost or scored twice | Manifest + `/missing`; unique serial; conflicts never overwrite; `PRIMARY KEY(sheet_id, key_version_id)` on scores | scanning property test; S7, S11 |
| I5 | Every mark traces to its image, key version and normalisation version | Stored on every score and result row; shown on the result page | S10 |
| I6 | Publish only when complete; nobody early | Preconditions at staging and every second until the minute; read model chooses the visible revision before any cache lookup | public-query tests; S12 |
| I7 | No silent change | Results rows are never updated; a correction is a new revision with a reason and a diff | S14 |
| I8 | Replaced cards and selections invalid everywhere | Card status in the read model; the QR is checked against the current status | S3, S5 |
| I9 | Everyone reached once per channel | `UNIQUE(intent_id, channel)`; time-out → other channel; exhausted intents reported | S13 |
| I10 | No one sees another's data | Candidate routes scoped to the token's candidate; presigned URLs only after an ownership check; public pages masked | "other candidate is forbidden" tests in each service |

## 6. Scenarios: status

All 18 scenarios pass end to end on a stack started from empty volumes (`docker compose down -v && docker compose up --build`, then `docker compose run --rm runner all --seed 42`, 19 Dec 2026). After every scenario the runner checks all 33 invariants of the 8 services: 594 checks, all held. Each scenario's logic is also covered by the owning service's automated tests (150 tests pass; 1 full-scale benchmark is skipped unless `FULL_SCALE=1`).

| # | Scenario | Status | What the run showed (seed 42, 10,000 candidates) |
|---|---|---|---|
| 1 | Gateway times out, success callback twice, one an hour late | **Pass** | Same order reused on the second press; paid after the status query; late duplicate ignored; gateway ledger: one capture, ₹500 net |
| 2 | Allocation; no overfill; accessibility; identical re-run | **Pass** | 10,001 seated; re-run: same input and output hash, 0 seat changes; 0 centre-shifts over capacity; 55/55 accessibility needs met |
| 3 | Centre with its candidates cancels | **Pass** | 330 moved (scaled from 900), nobody else moved; all reissued for the new centre; old QR codes show REPLACED; one message each, never twice per channel |
| 4 | Admit cards, worker killed halfway | **Pass** | Worker exited (137) after 5,303 of 10,001 cards and was restarted; run finished 10,001/10,001, 0 gaps, 0 duplicates |
| 5 | Photo updated after the card | **Pass** | Only that card reissued (v2 in 0.5 s via the urgent queue); v1 revoked and its QR shows REPLACED; neighbours unchanged |
| 6 | Thousands of downloads during generation | **Pass** | 4,000 status checks at 200 concurrent, ~1,150/s, 0 errors; every candidate saw where their card is |
| 7 | Broken upload resumes; same batch twice | **Pass** | Upload broke at 200/400; resume sent exactly the 200 missing; batch uploaded twice stored each sheet once |
| 8 | 3,000 unreadable sheets | **Pass** | 33 (0.33%, as 3,000/9 lakh) went to people; scoring continued; normalisation blocked until they were captured |
| 9 | Objections paid, upheld refunded once | **Pass** | 43 filed and paid (scaled from 12,000); 29 upheld and refunded once; 14 rejected; re-publishing the key decided nothing twice |
| 10 | Revised key: 3 changed, 1 dropped | **Pass** | 3,325 shift-2 sheets rescored; candidates see exactly Q17, Q42, Q88, Q103 with per-question marks that add up; image hash, key and normalisation versions shown |
| 11 | Scoring worker crashes mid-rescore | **Pass** | Worker died after 1,684 sheets; all chunks of both shifts finished; every sheet scored exactly once |
| 12 | Live at the minute; lookups with scoring stopped | **Pass** | Before the minute 50/50 lookups "not published"; scoring and its worker stopped; at the minute 400/400 see the same revision |
| 13 | 9 lakh SMS at 100/s with 2% silent loss | **Pass** (scaled) | 10,000 SMS in 165 s at the cap; 187 lost silently, reached on WhatsApp; 34 with no second channel listed for a call; no duplicates per channel |
| 14 | Wrong normalisation found after publication | **Pass** | Revision 2 with the reason (shift 2 SD 38.88 → 36.00); ranks changed; all 11 affected departments, down for a simulated day, got every change in order, no gaps |
| 15 | Attendance late and out of order | **Pass** | Report #770 accepted; #769 arriving 3 h later ignored; the absent candidate's sheet flagged, not scored |
| 16 | Corrupt image in the queue | **Pass** | Quarantined after 3 tries; the 50 sheets around it read; alert raised |
| 17 | Event changes shape, old and new side by side | **Pass** | AdmitCardIssued from a v1 and a v2 producer, each handled by public-query (reads v1) and notifications (reads v2) |
| 18 | Merit list deleted and rebuilt | **Pass** | Rebuilt merit hash equals the published hash; public-query read model rebuilt from the producers' history; lookups identical |

What "scaled" means: the brief's sizes (900 candidates at a centre, 12,000 objections, 3,000 unreadable sheets, 9 lakh SMS) are kept as proportions of the 10,000-candidate demo. The full-size figures are extrapolated in operations.md from these measured rates.

## 7. Known bugs and limitations

Honest list, most important first.

- **Scale.** The live stack runs 10,000 candidates (the brief's update allows a scaled-down build). Only the pure algorithms (allocation, normalisation) were run at 9 lakh, in-process. Throughput at full scale is extrapolated in operations.md from measured per-worker rates; it was not run.
- **OMR is simulated.** Sheet "images" are SVGs that draw the bubble grid and embed the marks as metadata. Upload, dedupe, review, quarantine and attendance handling are real; optical recognition is not.
- **One Postgres and one Redis** locally, so each is a single point of failure for the demo. Production would run managed, replicated instances and split Redis into a queue instance and a cache instance (operations.md).
- **Tracing is home-grown**: spans for HTTP requests, events and jobs go to a capped Redis list per trace id and ops shows them. It is not OpenTelemetry, has no sampling, and is not a metrics system.
- **Fan-out knows its subscribers.** The outbox relay copies each event to every subscribing service's queue using the subscription table in `contracts`. A new consumer is one line plus a back-fill from the producer's history feed, but producers must be redeployed to pick it up.
- **Attendance is not a publication precondition.** Scoring stores attendance and scanning flags absent candidates' sheets, but publication does not wait for every centre to report.
- **Candidates without WhatsApp whose SMS is silently lost** are marked exhausted and listed for a helpdesk call; there is no third channel (email) in this build.
- **Re-running crash scenarios on a used stack.** Scenarios 4 and 11 kill a worker during a bulk run. Once the stack has generated every card or published final keys there is no new bulk work to interrupt; a re-run then checks the finished run instead. For a fresh kill, start from `docker compose down -v`.
- **Scenario 12 stops scoring through the Docker socket** (mounted into the runner by compose). Without it, that step is skipped with a message and the rest still runs.
- **Result lookup rate limit is per client IP.** Behind carrier-grade NAT many candidates share an address, so the limit must be generous (configurable); a per-roll-number limit would be a better second key.
- **Selection is simplified:** a merit-order walk over each candidate's department preferences. Reservation categories and post-level rules are not modelled.
- **Admit cards show the district, not the street address**, because the seat event does not carry the centre address (an additive contract change would fix it).
- **Dodo Payments is test mode only and lightly exercised.** One end-to-end test payment was taken through Dodo's test checkout and settled correctly (one ledger charge, one FeePaid, application confirmed, invariants held); the adapter's mapping, refunds and webhook signatures are covered by unit tests against a fake Dodo API, and the settlement path by an integration test. Refunds and webhooks were not exercised against Dodo itself, and the scenario runner only drives the simulator.
- **Department secrets** are derived from one base secret for the demo; production would store one secret per department in a vault.
- **The UI is deliberately plain.** There is no attendance entry form (the API and the runner do it).
- **One intermittent test.** In one of eight full test-suite runs, the notifications test "result messages are held until the minute" failed once; it passed in every other full run and in five isolated runs. Not yet explained; likely a timing assumption in the test.
- **Windows note:** Vitest on Windows fails when the shell's drive letter is lower-case; the config normalises it. The reviewer path (Linux containers) is unaffected.

## 8. Where I used AI and how I checked it

I built this with Claude Code (Anthropic's coding agent) as a pair. How the work was split and checked:

- **Planning first.** Before any code: a written implementation plan (docs/plan/implementation-plan.md) with derived requirements, the conflicts and decisions, architecture, invariants and scenario tiers, then a task breakdown with exact interfaces (docs/plan/tasks.md). A separate reviewer agent read the plan cold and asked what was still ambiguous; the answers went back into the plan.
- **Foundation by hand, services in parallel.** The platform library (outbox, inbox, jobs, clock, faults), the contracts and one complete reference service (registration) were written first and reviewed line by line. Each other service was then built by a separate agent working only in its own folder against the fixed contracts, with tests required for every invariant it owns.
- **Tests before code, and tests that can fail.** Each task listed the failing tests to write first. Several builders deliberately broke a guard (e.g. the double-processing check in scanning, the chunk-done guard in scoring) to confirm the tests catch it, then restored it. Property tests (fast-check) generate random action sequences for allocation, scanning and payments.
- **Checked against the running system.** Everything was then run end to end with the scenario runner on a stack started from empty volumes, with faults injected and every invariant checked after every scenario. That found real bugs the unit tests did not: an O(n²) invariant query (44 s → 0.2 s), a Postgres first-start race, a fault-switch cache that made one scenario test the wrong thing, a rate-limit artefact in the runner, and an invariant that was too strict when the clock jumps.
- **What I verified myself:** the decisions in section 2, the invariant mechanisms in section 5, the scenario results in section 6 (from the runner's output, not from the agents' reports), and the numbers in operations.md (measured on this stack).
