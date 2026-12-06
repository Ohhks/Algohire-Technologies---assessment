# ParikshaHub — Solution & Architecture Document

## 1. Derived Requirements & Stakeholder Conflict Resolution

| Conflict / Open Question | Stakeholders Pulling Apart | Our Engineering Decision |
| --- | --- | --- |
| **Payment Callback vs Status Query Disagreement** | Finance ("gateway sends duplicate/late callbacks") vs Facts ("callback and query disagree") | Deterministic `idempotency_key` (`fee:<appId>`, `obj:<appId>:<shift>:<q>`) with DB `UNIQUE` constraint. State transitions `INITIATED -> CAPTURED` only once; when callback and status query disagree, authoritative query status wins. |
| **Unreadable Sheets vs Result Deadline** | Board Chairman ("exact minute, never wrong") vs Scanning ("3,000 sheets unreadable by machine") | Two-tier gate: Provisional scoring never waits for `MANUAL_REVIEW` sheets (8.97L score immediately). **Final publication gate** blocks `publishExamResults` until zero sheets remain in `UPLOADED` or `MANUAL_REVIEW` (Invariant 6). Corrupt sheets are isolated to DLQ (`CORRUPT_QUARANTINED`) with operator alert. |
| **Centre Cancellation Without Global Re-Shuffle** | Controller ("deterministic allocation" vs "centre cancels 3 days prior") | Initial allocation sorts deterministically by `(appliedAt, applicationId)` and saves `ACTIVE` seats. On centre cancellation, ONLY candidates at that centre move to `DISPLACED`; old admit cards/QR tokens immediately emit `AdmitCardInvalidated`; only displaced candidates fill remaining capacity. |
| **SMS 100/s + 2% Silent Drops vs 30-Min SLA & No Duplicates** | IT Cell ("SMS drops 2% silently; WhatsApp costly & late receipts") vs Invariant 9 | Token-bucket rate limit at 100/s on SMS (`acquireSmsToken`). On silent drop / missing receipt, Watchdog routes ONLY unconfirmed recipients to WhatsApp failover. `UNIQUE(recipient_id, event_revision, template_type, channel)` prevents duplicates on any channel. |
| **Photo Update Behind 9 Lakh Bulk Run** | Helpdesk ("old photos on cards") vs Bulk Queue | RabbitMQ priority queue (`x-max-priority: 10`). Bulk allocation pushes `priority: 10`; photo updates & centre cancellations push `priority: 1`, jumping straight to the front and invalidating the old QR token immediately. |
| **Offline Centre Attendance Arriving Late** | Scanning ("uploads overnight") vs Centres ("offline attendance arrives hours late") | Decoupled `attendance_records` + `answer_sheets` convergence. If `ABSENT` arrives after a sheet was scored, `recordAttendance` flags the sheet `ABSENT_FLAGGED`, deletes its score, and emits `AttendanceRecorded`. |

## 2. System Architecture

```mermaid
flowchart TD
    UI["React + Vite Portal (Coral UI + Passkeys)"] --> GW["gateway-portal :4001 (portal schema)"]
    UI --> OPS["exam-ops :4002 (exam_ops schema)"]
    UI --> RES["results-service :4003 (results read-model)"]

    GW -->|"Transactional Outbox"| OB["outbox-relay"]
    OPS -->|"Transactional Outbox"| OB
    OB -->|"Topic Exchange"| RMQ["RabbitMQ Broker (Priority + DLQ)"]

    RMQ -->|"q.admit-cards (prio 1..10)"| WA["worker-admit"]
    RMQ -->|"q.scoring + .dlq"| WS["worker-scoring"]
    RMQ -->|"q.results-projection"| RES
    RMQ -->|"q.notifications + .retry"| WN["worker-notify"]

    WA --> S3["MinIO S3 (Photos, PDFs, OMR Sheets)"]
    WS --> OPS
    RES --> REDIS["Redis Cache (Result & QR Read Model)"]
    WN --> SIM["Simulators :4005 (Payment, SMS, WhatsApp, 40 Depts)"]
```

## 3. Service & Worker Boundaries

1. **`gateway-portal` (`portal` schema)**: Owns candidate identity, FIDO2 Passkeys, applications, photo versions, payments, and ₹100 objections. Never touches seat allocation or scoring tables.
2. **`exam-ops` (`exam_ops` schema)**: Owns districts, centres, deterministic seat allocation, chunked OMR ingestion, human review, versioned answer keys, and normalisation computation.
3. **`results-service` (`results` schema + Redis)**: Pure CQRS Read Model with **zero runtime calls** to `gateway-portal` or `exam-ops`. Serves admit status, public non-PII QR verification, controllable system clock, and peak result lookups even if `exam-ops` and all scoring workers are stopped. Stores immutable `scoring_history_log` for full merit rebuilds (Scenario 18).
4. **`notification-service` (`notifications` schema)**: Owns delivery ledger, deduplication constraints, SMS token-bucket back-pressure, WhatsApp failover, and dual-signed (HMAC-SHA256 + Ed25519) Department webhooks.
5. **Independent Workers**: `outbox-relay`, `worker-admit`, `worker-scoring`, `worker-notify` scale horizontally per bottleneck without locking API pods.

## 4. Key Architecture Decision Records (ADRs)

- **ADR-01 Transactional Outbox (`portal_outbox`, `ops_outbox`)**: Events are written in the same ACID PostgreSQL transaction as domain state. Crash between DB write and broker publish never causes state/event drift.
- **ADR-02 RabbitMQ over Redis Streams**: Native per-message priority (`x-max-priority: 10`), dead-letter exchanges (`q.scoring.dlq`), TTL retry queues (`q.notifications.retry`), and management observability on `:15672` without custom Lua scripts.
- **ADR-03 PostgreSQL + Drizzle ORM + MinIO S3**: Explicit SQL `CHECK (allocated_total <= total_capacity)` and `UNIQUE` constraints guard invariants at the storage engine level; binary PDFs/photos stay out of PostgreSQL in MinIO.
- **ADR-04 Controllable System Clock (`results.system_clock`)**: Time-gated publication (`announced_at`) is tested deterministically via `/api/admin/clock` without wall-clock sleeps.
- **ADR-05 Google 2027 Security Baseline**: Browser WebAuthn/FIDO2 Passkeys, strict CSP/HSTS/COOP headers, row-level candidate PII ownership guards, and dual HMAC-SHA256 + Ed25519 webhook signatures ready for post-quantum crypto-agility.

## 5. Scenario Scorecard (18 / 18 Covered)

| # | Scenario | Automated Test | Live Runner / UI | Notes |
| --- | --- | --- | --- | --- |
| 1 | Payment timeout + duplicate/late callback | Pass | Pass | DB unique `idempotency_key` |
| 2 | Deterministic allocation + capacity + accessibility | Pass | Pass | Property-tested with 40 random ops |
| 3 | Centre cancels 3 days prior, minimal move | Pass | Pass | Old QR invalidated immediately |
| 4 | Admit card bulk generation + worker kill | Pass | Pass | Idempotent `PENDING -> ACTIVE` |
| 5 | Photo update jumps bulk queue (Priority 1) | Pass | Pass | Old QR invalid; new PDF rendered |
| 6 | Concurrent downloads during generation | Pass | Pass | Served from `admit_read_model` |
| 7 | Chunked upload resume + duplicate batch | Pass | Pass | `upload_batches` + `ON CONFLICT` |
| 8 | Unreadable sheets -> human review & publish gate | Pass | Pass | Blocks final publish until resolved |
| 9 | 12k objections + upheld exact-once refund | Pass | Pass | `refund_idempotency_key` unique |
| 10 | Revised key (changed/dropped/multi-correct) | Pass | Pass | Itemized `provisional -> final` diff |
| 11 | Scoring worker crash mid-rescore | Pass | Pass | Idempotent per `answer_key_version` |
| 12 | Exact minute publish + lookups w/ scoring stopped | Pass | Pass | Redis + `results-service` isolated |
| 13 | SMS 100/s + 2% silent drop -> WhatsApp failover | Pass | Pass | Zero same-channel duplicates |
| 14 | Post-pub normalisation revision + down dept | Pass | Pass | Retry queue holds 503 webhooks |
| 15 | Late out-of-order `ABSENT` attendance | Pass | Pass | Sheet flagged, score voided |
| 16 | Corrupt sheet enters queue -> DLQ | Pass | Pass | Isolated to `q.scoring.dlq` |
| 17 | Event schema v1 & v2 side-by-side | Pass | Pass | `upcastEvent` normalizes v1 -> v2 |
| 18 | Merit list deleted & rebuilt from history | Pass | Pass | Replayed from `scoring_history_log` |

## 6. Known Limitations & Honest Tradeoffs

- **Local Embedded Test Driver vs Full Docker**: `vitest` defaults to `USE_EMBEDDED_INFRA=1` (PGlite WASM Postgres + in-memory cache/broker) so tests run in seconds without external daemons, while `docker compose up` exercises real PostgreSQL 16, Redis 7, RabbitMQ 3, and MinIO.
- **SMS 9-Lakh 30-Minute Throughput**: A single SMS vendor capped at 100 msg/s handles 180,000 messages in 30 minutes. Reaching 9,00,000 in 30 minutes requires either 5 parallel vendor accounts (500 msg/s) or routing overflow straight to WhatsApp (documented in `docs/operations.md`).
- **Passkey Simulation**: Uses real browser Web Crypto ECDSA P-256 keys and credential storage without requiring an HTTPS RP-ID domain on `localhost`.

## 7. AI Assistance & Verification Log

- AI tools were used to scaffold schema boilerplate, React Coral UI components, and test harnesses.
- Every invariant, SQL constraint, scoring calculation (`+1 / -0.25 / 0`), normalisation formula, TypeScript compilation (`tsc`), frontend build (`vite build`), Hallmark design lint (`sloplint.mjs`: 0 FAIL), Vitest suite (`npm test`), seeded HTTP scenario runner (`npm run scenarios`), and load test (`npm run load-test`) were directly executed and verified against live outputs.
