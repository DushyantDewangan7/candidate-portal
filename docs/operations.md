# ParikshaHub: operations

How the platform runs, how it would handle the two hard days (admit-card release and result day), what breaks first, how marks and money stay correct, what to watch, and what it would cost. Numbers marked **measured** come from the local stack (Docker Desktop on a 12-core laptop, 7 GB for Docker); everything else is an estimate from those numbers.

## 1. The deployed setup

The live demo (http://ec2-13-235-19-126.ap-south-1.compute.amazonaws.com) is one AWS EC2 `m7i-flex.large` (2 vCPU, 8 GB, 30 GB gp3, Mumbai) running exactly what `docker compose up` runs, set up by [tools/deploy/ec2-user-data.sh](../tools/deploy/ec2-user-data.sh) with its own random secrets; about $0.10/hour. HTTPS via CloudFront is pending AWS account verification. The table shows the local setup and how it maps to production.

| Component | Local (compose) | Production shape |
|---|---|---|
| nginx gateway + React app | 1 container | CDN in front of a static bucket for the app; an L7 load balancer for `/api` |
| 9 services | 1 container each | 2+ replicas each behind the load balancer (stateless; state is in Postgres) |
| 8 kinds of worker | 1 container each, `--scale` any of them | autoscaled on queue depth (KEDA-style) |
| PostgreSQL | 1 server, 8 databases, 8 logins | managed Postgres (Multi-AZ); the busiest (scoring, scanning) can move to their own instances without code changes |
| Redis | 1 instance (AOF) for queues, cache, clock, faults, traces | two managed clusters: one for queues (`noeviction`, AOF), one for cache (LRU) |
| Object storage | SeaweedFS | S3 (sheets, admit cards, result files) with CloudFront for downloads |
| Simulators | 5 containers | the real gateway, SMS and WhatsApp vendors, scanning hubs and departments |
| Payment gateway | the simulator by default; Dodo Payments test mode with `PAYMENT_GATEWAY=dodo` (README) | Dodo live mode (or any hosted checkout) behind the same adapter; webhooks on, status checks kept as the source of truth |

## 2. Numbers measured on the local stack

| What | Measured |
|---|---|
| Fee settlement → application confirmed, through outbox, queue and handler (seed) | 10,000 confirmations in about 40 s (~250/s, one process per service) |
| Allocation, 10,001 candidates, in the allocation worker | ~1 s; a re-run on the same data: identical hash, 0 seat changes |
| Allocation, 9 lakh candidates / 9.45 lakh seats (pure function, in-process) | 5.3 s |
| Admit cards, 10,001 PDFs, one worker container (2 at a time), killed once halfway and restarted | 170 s end to end (~59 cards/s per worker); PDF render 13–21 ms, render + store + commit 35–46 ms per card |
| Photo update → new admit card (urgent queue) | 0.5 s |
| Admit-card status lookups, 4,000 at 200 concurrent | ~1,150/s, p50 157 ms, p95 373 ms, 0 errors |
| Sheet upload through the hub simulator, 9,100 sheets in 1,000-sheet batches, then read by one scan-worker, plus 43 objections filed and paid (S9) | ~98 s in total |
| Rescoring 3,362 sheets with the worker killed after 1,734 | done in 33 s including ~28 s for the lock on the dead worker's chunk to expire |
| Every service's invariant report | ~100 ms each at 10,000 candidates |
| Result lookups through nginx (k6), one public-query container | ~960/s at 600 users, p50 12 ms, p95 200 ms, 0 errors; saturates at ~1,200/s |
| Result lookups, three public-query containers | ~2,070/s at 2,000 users, p95 560 ms, 0 errors (laptop CPU shared with k6, nginx and Postgres) |
| Result SMS at the vendor cap | 10,000 messages in ~146 s (the 100/s limiter holds); 2% silently lost and re-sent on WhatsApp after the 10-minute receipt time-out |

## 3. Admit-card release

**Load.** 9 lakh cards generated before release; then ~9 lakh downloads in 48 hours (average ~5/s; expect 20–50× at the opening hour, ~250/s).

**Generation.** Measured ~59 cards/s per worker process. 9 lakh cards take ~4.2 h with one worker, ~25 min with 10. Workers scale on `admit-card.bulk` depth; the urgent queue has its own worker slots, so reissues (photo changes, centre moves) stay sub-second while bulk runs.

**Downloads.** The candidate's card status comes from public-query (measured ~1,150/s on one container); the PDF itself is a short-lived presigned URL to object storage, so bytes never pass through Node. In production the PDF sits behind CloudFront.

**What breaks first.** CPU on the admit-card workers during generation (PDF rendering); then Postgres write rate if workers scale far past ~20 (each card is one transaction). Downloads are bounded by object storage, not by us.

**If a worker dies.** Its chunk's lock expires (15 s) and another worker takes it; cards already made are skipped because the card id and PDF key are deterministic. Scenario 4 proves it on every run.

## 4. Result day

**Load.** ~20 lakh lookups in the first hour (555/s average; plan for 5,000/s in the first minutes) and ~9 lakh notifications within 30 minutes.

**Lookups.** public-query answers from its own Postgres tables with a Redis cache in front; it never calls scoring. The revision becomes visible by the shared clock, not by a write at the minute, so there is no thundering herd of writes and nothing to fail at 10:00:00.

**Load test (measured).** `docker compose run --rm k6` ramps simulated candidates (each from its own address, so the per-IP rate limit applies per candidate) through nginx to `POST /api/public-query/results/lookup`.

| Setup | Users (peak) | Throughput | p50 | p95 | Errors |
|---|---|---|---|---|---|
| 1 public-query container | 600 | 957 req/s | 12 ms | 200 ms | 0 (69 "not published": applicants with no result) |
| 1 public-query container | 2,000 | 1,195 req/s | 254 ms | 2.3 s | 1.7% (502/504) |
| 3 public-query containers | 2,000 | 2,074 req/s | 65 ms | 563 ms | 0 |

**Where it starts to struggle.** One public-query process is single-threaded Node: it saturates at ~1,200 lookups/s while Postgres stays under 3% CPU and Redis under 2%, so the read side scales out horizontally and the database is not the limit at this size. A first version of the gateway failed at ~700 req/s with 502s: nginx opened a new upstream connection per request and ran out of local ports. Upstream keep-alive fixed it.

**Sizing for result day.** 20 lakh lookups in the first hour is 555/s on average; plan for 5,000/s in the first minutes. At ~900 req/s per container with p95 under 250 ms, that is 6 containers for the peak plus headroom: run 8 behind the load balancer from 30 minutes before the minute, with the result response cacheable per candidate for its revision. Postgres reads are served mostly from the Redis cache; a read replica for public-query is the next step past ~10,000/s.

**Notifications (decision C1).** The SMS vendor's 100/s cap gives 1.8 lakh in 30 minutes, so SMS alone cannot meet the target. With WhatsApp first for the ~85% who have it and SMS for the rest, SMS carries ~1.35 lakh (22.5 min at the cap) and WhatsApp ~7.65 lakh (needs ~425/s, within a business-tier WhatsApp account, or several sender numbers). Messages released at the minute; silent SMS loss detected after 10 minutes without a receipt and retried on WhatsApp; candidates with no second channel go to a helpdesk call list.

**What breaks first.** For lookups: Node CPU in public-query (JWT-free public endpoint, JSON serialisation), then the Postgres connection pool when the cache is cold. For notifications: the vendors' rate limits, by design: work waits in the queue (back-pressure), it is never dropped.

**Scoring down at the minute.** Scenario 12 stops scoring and its worker before the minute; lookups still go live and answer.

## 5. How queues drain

| Queue | Drain rate (measured / planned) | When it backs up |
|---|---|---|
| `ev.<service>` | hundreds/s per consumer | a consumer is down: events wait in its queue and apply when it returns (inbox makes replays safe) |
| `admit-card.bulk` | ~59 cards/s per worker | add workers; urgent work is unaffected |
| `scan.read` | hundreds of sheets/s per worker (parsing is cheap) | at 2 lakh sheets/night, one worker clears the night's uploads in minutes |
| `scoring.chunk` | 1,000-sheet chunks, ~1–2 s each | a dead worker's chunk waits ~15–30 s for its lock to expire |
| `notify.sms` | fixed 100/s by the global limiter | by design; vendor 429s pause the queue |
| `webhook.dept` | one in flight per department | a department is down: its deliveries back off (1 min → 1 h) for 7 days; others are unaffected |

## 6. How marks and money stay correct

- **Money.** One fee order per candidate, reused on retry; the gateway's status query, not a callback, settles it; a second capture is refunded automatically; refunds are unique per objection with an idempotency key at the gateway. The ledger is checked continuously (`payments.*` invariants) and against the gateway's own ledger by scenario 1 and 9.
- **Marks.** Keys and normalisations are versioned rows; a score is unique per (sheet, key version); results of a revision are written once and never updated; a revision carries the hash of its merit list, and the merit list can be rebuilt from history and must match (scenario 18). Publication re-checks every precondition every second until the minute and disarms if anything changes.
- **Every component checks its own invariants** (`/internal/invariants`), gathered by ops; the scenario runner checks all of them after every scenario.

## 7. Monitoring and alerts

| Signal | Source | Alert when |
|---|---|---|
| Invariant report | `GET /api/ops/invariants` | any invariant false (page someone) |
| Queue depth and age | `GET /api/ops/queues` | depth growing for 10 min, or the oldest job older than its SLA (e.g. urgent card > 1 min) |
| Dead letters | `GET /api/ops/dead-letters` | any new dead letter |
| Alerts list | `GET /api/ops/alerts` (corrupt sheets, disarmed revisions, exhausted messages, department give-ups, stalled rescoring) | every entry goes to the on-call channel |
| Publication | scoring `/publication/preconditions` | any check false within 30 min of a scheduled minute |
| Payments | `payments.*` invariants, pending orders older than 15 min | non-zero |
| Traces | `x-trace-id` on every response; `GET /api/ops/traces/<id>` | used for debugging, not alerting |

In production these would be exported as metrics (Prometheus) and logs (JSON with `traceId`, already the format) to a log store; OpenTelemetry would replace the home-grown span list.

## 8. Rough monthly cost (AWS Mumbai, on-demand, steady state)

| Item | Size | Rough cost / month |
|---|---|---|
| Containers (services + workers) | ~8 vCPU / 16 GB steady; bursts on release and result days | $300 |
| PostgreSQL | db.r6g.large Multi-AZ, 200 GB gp3 | $450 |
| Redis | two cache.r6g.large with a replica each | $500 |
| Object storage + CDN | ~400 GB (sheets ~300 KB × 9 lakh, cards ~100 KB × 9 lakh), ~200 GB egress | $40 |
| Load balancer, logs, metrics | | $100 |
| **Infrastructure total** | | **~$1,400 (≈ ₹1.2 lakh)** |
| Messages (per full wave to 9 lakh) | ~1.35 lakh SMS + ~7.65 lakh WhatsApp utility messages | ≈ ₹1–2 lakh per wave, depending on vendor rates |

The exam runs once a year, so most of the year the platform can run at the minimum size; messaging is the main variable cost.
