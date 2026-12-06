# ParikshaHub — Saptagiri State Recruitment Board Platform

Resilient, event-driven full-stack examination platform handling candidate registration, idempotent fee and objection payments, deterministic centre allocation, priority admit card PDF generation, resumable district hub OMR ingestion, versioned answer key scoring and normalisation, time-gated result publication, and multi-channel notifications.

## Links & Deliverables Index

- **Live Deployment URL**: `Not deployed` *(per Algohire Dec 5 assessment update; runs locally in 1 command via Docker Compose or `npm run dev:all`)*
- **Walkthrough Video (≤ 3 min)**: `ParikshaHub_Walkthrough_3min.mp4` *(Google Drive view link — update once Drive upload completes)*
- **Documents**:
  - [Solution Document](docs/solution.md) — derived requirements, conflicts & decisions, architecture diagram, service boundaries, ADRs, scenario scorecard, AI verification log
  - [OpenAPI 3.1 Specification](docs/openapi.yaml) — public, candidate, ops, admin, and department endpoints
  - [Events & Queues Catalogue](docs/events.md) — v1/v2 schemas, producers, consumers, retry/DLQ rules, department signature verification
  - [Operations & Capacity Plan](docs/operations.md) — real scale math for 9 lakh admit cards and 20 lakh/hr result lookups, bottlenecks, alerts, monthly cost

## One-Command Setup (Fresh Clone with Docker)

```bash
git clone https://github.com/Ohhks/Algohire-Technologies---assessment.git
cd Algohire-Technologies---assessment
cp .env.example .env
docker compose up --build
```

Services start automatically with database migrations and realistic demo data (30 districts, 450 centres, 3 shifts, 40 departments, 7 role logins, and 12 sample candidates):

| Component | URL / Port | Purpose |
| --- | --- | --- |
| Frontend Portal | `http://localhost:3000` | Coral stationery public verifier & 7-role workbench |
| `gateway-portal` | `http://localhost:4001` | Auth (Passkey + JWT), Applications, Photos, Payments, Objections |
| `exam-ops` | `http://localhost:4002` | Allocation, Centre Cancellation, Chunked Scans, Keys, Scoring |
| `results-service` | `http://localhost:4003` | Isolated CQRS Read Model, QR checks, Merit Rebuild, System Clock |
| `notification-service` | `http://localhost:4004` | Multi-channel SMS/WhatsApp failover & Dept webhook tracker |
| `simulators` | `http://localhost:4005` | Fault-injectable Payment, SMS, WhatsApp & Department receivers |
| RabbitMQ Management UI | `http://localhost:15672` | User `pariksha` / `pariksha_pass` — inspect queues, priorities & DLQs |
| MinIO S3 Console | `http://localhost:9001` | User `minioadmin` / `minioadmin` — inspect photos, PDFs & OMR sheets |

### Local Zero-Docker Quickstart (Optional)

```bash
npm install
npm --prefix frontend install
npm --prefix frontend run build
npm run dev:all
# Open http://localhost:3000 (serves frontend + proxies all services & simulators)
```

## Scaling & Fault Resilience Commands

```bash
# Scale admit card and scoring workers horizontally
docker compose up -d --scale worker-admit=4 --scale worker-scoring=4 --scale worker-notify=2

# Kill a worker mid-run (Scenario 4 / 11) and verify remaining workers finish cleanly
docker compose kill worker-admit
docker compose kill worker-scoring

# Stop exam-ops completely on Result Day and verify lookups & QR checks stay 100% up
docker compose stop exam-ops
```

## Running Tests, Scenario Runner & Load Test

```bash
# 1. Automated invariant + property-based random sequence + all 18 scenarios suite
npm test

# 2. Seeded end-to-end scenario runner against live running stack
npm run scenarios -- --seed 20261206

# 3. Scaled-down result-day lookup load test (measures RPS, p50/p95/p99, saturation point)
npm run load-test
```

## Demo Logins

All demo accounts share password `Pariksha@2026` (or use the 1-click Role Switcher / FIDO2 Passkey flow in the UI):

| Role | Email | Capabilities |
| --- | --- | --- |
| Candidate | `candidate@ssrb.gov.in` | Pay fee, update photo (priority 1), download admit PDF, file objections, view result |
| Controller of Exams | `controller@ssrb.gov.in` | Run deterministic allocation, cancel centres, control system clock, publish/rebuild merit |
| Finance Officer | `finance@ssrb.gov.in` | Inspect idempotent payments and exact-once objection refunds |
| Scanning Hub | `scanner@ssrb.gov.in` | Upload chunked batches, resolve human-review queue |
| Subject Expert | `expert@ssrb.gov.in` | Revise final answer keys (changed/dropped/multi-correct) & resolve objections |
| Candidate Helpdesk | `helpdesk@ssrb.gov.in` | Inspect roll number admit card & mark change history |
| Recruiting Department | `dept01@ssrb.gov.in` | Verify signed selection webhooks & simulate endpoint downtime |
