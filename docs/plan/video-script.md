# Walkthrough video script (≤ 3 minutes)

The brief asks for: the architecture, one candidate from application to published result through the events and queues, then scenario 4 or 11 run live with a worker killed and the invariants holding. Not a tour of screens.

## Before you press record (about 10 minutes)

```bash
docker compose down -v
docker compose up -d --build          # wait for: docker compose logs -f seed  →  "Seed done"
docker compose run --rm runner scenario 2 --seed 42      # allocate seats so cards can be generated
```

Open in the browser, each in its own tab:
1. `docs/solution.md` on GitHub (the architecture diagram, section 3)
2. http://localhost:8080/staff/ops (sign in as `ops` / `demo123`)
3. A terminal at the repo root, font large enough to read

## Script

**0:00–0:35: Architecture** (tab 1, the diagram)

> "ParikshaHub is nine services. Each owns its own Postgres database and cannot open another's. They talk only through events: a service writes its change and the event in one transaction, an outbox relay puts the event on a BullMQ queue for each subscriber, and the subscriber applies it once, using an inbox table. Slow or bulk work — allocation, admit cards, scanning, scoring, SMS, WhatsApp, department webhooks — runs in workers that scale on their own. Payment gateway, SMS, WhatsApp, scanning hubs and departments are simulators with fault switches. One `docker compose up` runs all of it."

**0:35–1:30: One candidate's path** (terminal, then the ops tab)

Run scenario 1 and narrate while it runs:

```bash
docker compose run --rm runner scenario 1 --seed 42
```

> "A new applicant signs up, applies and pays. I've told the gateway to time out, send the success callback twice, and hold one back. The callback only triggers a status query; the order is paid once; an hour later by the system clock the duplicate arrives and changes nothing. The gateway's own ledger shows one charge."

Copy a `trace tr_…` id from the output (or the `x-trace-id` of any request) into Ops → Trace:

> "One trace id follows the request into the event, across the payments and registration services. From here the same event drives the rest: ApplicationConfirmed goes to exam-ops for a seat, to admit-cards for the card, to scoring and notifications. Sheets come back through scanning; scoring stages a revision that public-query shows at the announced minute, by the clock, even with scoring stopped."

(Optional, 10 s: show the candidate portal for `cand000001` with the step-by-step journey.)

**1:30–2:50: Scenario 4 with a worker killed** (terminal split in two)

Left terminal:

```bash
docker compose run --rm runner scenario 4 --seed 42
```

Right terminal, once progress shows a few thousand cards:

```bash
docker compose kill admit-card-worker
docker compose ps admit-card-worker        # Exited
docker compose start admit-card-worker
```

> "The runner starts admit cards for ten thousand candidates. I kill the worker in the middle of a chunk. Its job is locked to a dead worker; after the lock expires another worker takes it. Cards already made are skipped, because a card's id and PDF location are deterministic: retrying rewrites the same file. The run finishes: every task done, zero gaps, zero duplicates, and then every invariant of every service is checked: fee charged once, no centre over capacity, one seat each, no sheet lost, nothing published early."

(The runner also kills the worker itself through a fault switch, so even if you skip the manual kill the run shows one crash.)

**2:50–3:00: Close**

> "All eighteen scenarios run the same way with `runner all`; the solution document says what passes and what doesn't."

## Tips

- Record at 1920×1080; zoom the terminal to ~140%.
- If scenario 4 says every card is already current, you skipped `down -v`: cards exist, there is nothing to kill.
- Upload to Google Drive or Loom with "anyone with the link can view", open the link in a private window, then put it in the README and the form.
