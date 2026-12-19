# ParikshaHub

The platform that takes the Saptagiri State Recruitment Board's written exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications, built so that last year's failures (double charges, overfilled centres, stale admit cards, a revised key applied to two shifts of three, a results site that fell over, triple and missing SMS) cannot happen again.

- **Live URL:** not deployed (per the hiring team's update, the platform runs locally).
- **Walkthrough video:** _link to be added_

## Run it (only Docker is needed)

```bash
git clone <this repo> parikshahub && cd parikshahub
docker compose up --build
```

That one command starts Postgres, Redis, an S3-compatible store (SeaweedFS), 9 services, 8 workers, 5 simulators, nginx with the web app, and loads demo data (10,000 fictional candidates, 60 centres, 40 departments). First build takes a few minutes. When the `seed` container prints **Seed done**, open **http://localhost:8080**.

Give Docker Desktop at least 6 GB of memory (8 GB is comfortable).

### Demo logins (password `demo123` for all)

| Role | Username |
|---|---|
| Candidate | `cand000001` … `cand010000` (or sign up on the login page) |
| Controller of examinations | `controller` |
| Finance | `finance` |
| Subject expert | `expert` |
| Helpdesk | `helpdesk` |
| Operations | `ops` |
| Invigilator (attendance) | `invigilator` |
| Scanning hub | `hub-01` … `hub-30` |
| Recruiting department | `dept-01` … `dept-40` |

## Tests, scenarios, load test

```bash
docker compose run --rm tests                         # unit, integration and property tests
docker compose run --rm runner list                   # the 18 scenarios
docker compose run --rm runner scenario 4 --seed 42   # one scenario, end to end, faults injected, then every invariant checked
docker compose run --rm runner all --seed 42          # the whole exam lifecycle in order
docker compose run --rm runner invariants             # invariant report from every service
docker compose run --rm k6                            # result-lookup load test (run scenario 12 first)
docker compose run --rm -e PEAK_VUS=2000 k6           # push harder to find where it struggles
```

The runner is repeatable from its seed: the seed decides the candidates' answers, the faults injected and the order of actions.

## Operate it

```bash
docker compose up -d --scale admit-card-worker=3     # more workers of any kind
docker compose up -d --scale public-query=3          # more read-side capacity for result day (nginx balances across them)
docker compose kill scoring-worker                   # kill one component; watch the rest cope
docker compose start scoring-worker
docker compose logs -f admit-card-worker             # every line carries a traceId
```

- **Ops console:** http://localhost:8080/staff/ops (log in as `ops`): system clock (set, advance, freeze), queue depths and dead letters, fault switches for every simulator and worker, invariants, alerts, and any trace by id.
- **Trace a request:** every response has an `x-trace-id` header; the same id is on every event and job it caused. `GET http://localhost:8080/api/ops/traces/<id>` (or the ops console) shows it across services.
- **Service ports** on localhost: registration 4001, payments 4002, exam-ops 4003, admit-cards 4004, scanning 4005, scoring 4006, notifications 4007, ops 4009; simulators 4101–4105; S3 8333. public-query has no host port (so it can scale): use http://localhost:8080/api/public-query/…

## Documents

| Document | What is in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements I derived, conflicts and decisions, architecture, decision records, scenario status, known limitations, AI use |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retry rules, how a department verifies a notification |
| [docs/openapi.yaml](docs/openapi.yaml) | Public and department HTTP endpoints |
| [docs/operations.md](docs/operations.md) | How it runs, admit-card release and result day: what scales, what breaks first, numbers, monitoring, cost |
| [docs/plan/](docs/plan/) | The implementation plan and task breakdown written before the code |

## Repository layout

```
packages/platform    outbox + relay, inbox consumer, jobs, clock, trace, faults, auth, S3 (shared plumbing)
packages/contracts   event schemas and versions, subscriptions, queues, reference data
packages/domain      pure logic: allocation, scoring, normalisation, merit, explanations
services/<name>      one folder per service: schema, migrations, API, event handlers, worker, invariants, tests
simulators/<name>    payment gateway, SMS, WhatsApp, scanning hub, department endpoint
tools/runner         scenario runner + invariant checker
tools/seed           demo data
tools/load           k6 load test
web                  React + Vite app
```
