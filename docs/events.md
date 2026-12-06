# ParikshaHub — Events & Queues Catalogue

Every domain event wraps its payload in a standard versioned envelope:

```json
{
  "eventId": "evt-uuid",
  "eventType": "ResultPublished",
  "schemaVersion": 2,
  "correlationId": "req-uuid",
  "occurredAt": "2026-12-20T10:00:00.000Z",
  "payload": {}
}
```

## RabbitMQ Topology (`pariksha.events` Topic Exchange)

| Queue | Routing Keys | Priority / DLQ | Consumer | Retry & Failure Policy |
| --- | --- | --- | --- | --- |
| `q.admit-cards` | `admit.*`, `application.photo_updated` | `x-max-priority: 10`, DLQ `q.admit-cards.dlq` | `worker-admit` | Manual ack; idempotent `PENDING -> ACTIVE` check; photo updates run at priority 1 |
| `q.scoring` | `scan.*`, `key.*`, `attendance.*` | DLQ `q.scoring.dlq` | `worker-scoring` | Corrupt sheets (`corrupt: true`) are quarantined to `CORRUPT_QUARANTINED` and rejected (`nack(false, false)`) straight to `q.scoring.dlq` without blocking healthy sheets |
| `q.results-projection` | `admit.*`, `allocation.*`, `scoring.*`, `result.*` | DLQ `q.results-projection.dlq` | `results-service` | Deduplicated via `notifications.processed_events`; updates PostgreSQL read model + Redis |
| `q.notifications` | `notify.*`, `result.published`, `allocation.reassigned` | `x-max-priority: 10`, Retry `q.notifications.retry` (TTL 2000ms), DLQ `q.notifications.dlq` | `worker-notify` | 100/s SMS token bucket; silent drops fail over to WhatsApp; failed Dept webhooks route to retry queue |

## Event Catalogue & Schema Versioning

- **`PhotoUpdated` (v2)**: `{ applicationId, rollNumber, photoKey, photoVersion, priority: 1 }` — Produced by `gateway-portal` outbox; consumed by `worker-admit` to invalidate old card & jump bulk queue.
- **`CandidateAllocated` (v2)**: `{ applicationId, rollNumber, centreId, centreName, districtCode, shiftCode, seatNo, isGroundFloor, hasScribe, allocationVersion, photoVersion, qrToken }` — Produced by `exam-ops` outbox; consumed by `results-service`.
- **`AdmitCardRequested` (v1 -> v2)** / **`AdmitCardGenerated` (v2)** / **`AdmitCardInvalidated` (v2)**: Lifecycle of PDF + QR token generation and revocation.
- **`SheetUploaded` (v2)**: `{ rollNumber, applicationId, shiftCode, sheetObjectKey, corrupt }` — Produced by `exam-ops` outbox; consumed by `worker-scoring`.
- **`KeyRevised` (v2)**: `{ shiftCode, keyVersion, droppedQuestions, changedQuestions }` — Triggers idempotent re-scoring of all eligible sheets in `shiftCode`.
- **`ResultPublished` (v1 -> v2 Upcaster)**:
  - `v1` payload: `{ applicationId, rollNumber, shiftCode, dob, marks, wrongCount, revision }`
  - `v2` payload: `{ applicationId, rollNumber, shiftCode, dob, rawMarks, normalisedMarks, wrongCount, provisionalMarks, breakdown, sheetObjectKey, answerKeyVersion, normalisationVersion, revision, reason }`
  - Upcaster (`src/shared/events.ts`) transparently maps `v1.marks -> rawMarks & normalisedMarks` so mixed v1/v2 services run side-by-side.
- **`DepartmentSelectionChanged` (v2)**: `{ departmentCode, eventRevision, selectedCount, candidates[], reason }` — Delivered to department webhook URLs.

## How a Recruiting Department Verifies a Webhook Notification

Every HTTP POST from `worker-notify` includes three headers:
1. `X-SSRB-Timestamp`: ISO-8601 UTC timestamp
2. `X-SSRB-Signature-HMAC`: `HMAC_SHA256(secret, "${timestamp}.${rawJsonBody}")`
3. `X-SSRB-Signature-Ed25519`: Base64 Ed25519 signature over `"${timestamp}.${rawJsonBody}"` (public key exposed at `GET /health` on `gateway-portal`)

Verification steps for department receivers:
1. Reject timestamps older than 5 minutes to prevent replay attacks.
2. Compute `expected = HMAC_SHA256(departmentSecret, timestamp + "." + rawBody)` and compare with constant-time `timingSafeEqual`.
3. Optionally verify `X-SSRB-Signature-Ed25519` using the board's Ed25519 public key for asymmetric non-repudiation.
4. Deduplicate by `(departmentCode, eventRevision)` and return HTTP `200`. Returning `5xx` safely keeps the payload in RabbitMQ's retry queue until the department server recovers.
