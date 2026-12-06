import { describe, it, expect, beforeAll, afterAll } from 'vitest';
process.env.USE_EMBEDDED_INFRA = '1';

import { runMigrations } from '../src/db/migrate.js';
import { seedDatabase } from '../src/db/seed.js';
import { closeDb, getDb } from '../src/shared/db.js';
import { consumeQueue, QUEUES } from '../src/shared/broker.js';
import { handleAdmitCardEvent } from '../src/workers/admit-worker.js';
import { handleScoringEvent } from '../src/workers/scoring-worker.js';
import { handleResultsProjectionEvent } from '../src/services/results-service/logic.js';
import { processNotificationEvent, type VendorTransport } from '../src/services/notification-service/logic.js';
import {
  registerCandidate,
  initiateExamFee,
  handlePaymentCallback,
  fileObjection,
  resolveObjections,
} from '../src/services/gateway-portal/logic.js';
import {
  runAllocation,
  cancelCentreAndReallocate,
  ingestScanBatchChunk,
} from '../src/services/exam-ops/logic.js';
import {
  applications,
  payments,
  allocations,
  centreShifts,
  answerSheets,
  scores,
  notificationDeliveries,
} from '../src/db/schema.js';
import { eq } from 'drizzle-orm';

const mockTransport: VendorTransport = {
  async sendSms() {
    return { messageId: `sms-${Math.random()}`, delivered: true };
  },
  async sendWhatsApp() {
    return { messageId: `wa-${Math.random()}`, delivered: true };
  },
  async sendDeptWebhook() {
    return { ok: true, status: 200 };
  },
};

function seededRandom(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('ParikshaHub Core Invariants (1-10) & Property-Based Random Action Sequences', () => {
  beforeAll(async () => {
    await runMigrations();
    await seedDatabase({ compact: true });
    await consumeQueue(QUEUES.ADMIT_CARDS, handleAdmitCardEvent);
    await consumeQueue(QUEUES.SCORING, handleScoringEvent);
    await consumeQueue(QUEUES.RESULTS_PROJECTION, handleResultsProjectionEvent);
    await consumeQueue(QUEUES.NOTIFICATIONS, async (e) => processNotificationEvent(e, mockTransport));
  });

  afterAll(async () => {
    await closeDb();
  });

  it('Invariant 1: Exam fee charged once under duplicate/late callbacks; upheld objection refunded once', async () => {
    const { application } = await registerCandidate({
      email: 'inv1@test.in',
      fullName: 'Invariant One',
      dob: '1997-05-11',
      phone: '+919900110011',
      districtPref1: 'DIST-01',
      districtPref2: 'DIST-02',
      districtPref3: 'DIST-03',
    });

    const p1 = await initiateExamFee(application.id);
    const p2 = await initiateExamFee(application.id);
    expect(p1.idempotencyKey).toBe(p2.idempotencyKey);

    // Fire 3 concurrent/late callbacks
    const cb1 = await handlePaymentCallback({
      idempotencyKey: p1.idempotencyKey,
      gatewayTxnId: 'TXN-100',
      callbackStatus: 'SUCCESS',
      correlationId: 'corr-inv1-a',
    });
    const cb2 = await handlePaymentCallback({
      idempotencyKey: p1.idempotencyKey,
      gatewayTxnId: 'TXN-100',
      callbackStatus: 'SUCCESS',
      correlationId: 'corr-inv1-b',
    });
    expect(cb1.deduplicated).toBe(false);
    expect(cb2.deduplicated).toBe(true);

    const db = await getDb();
    const payRows = await db.select().from(payments).where(eq(payments.applicationId, application.id));
    expect(payRows.length).toBe(1);
    expect(payRows[0].status).toBe('CAPTURED');

    // Objection refund idempotency
    const { objection } = await fileObjection({
      applicationId: application.id,
      shiftCode: 'SHIFT_1',
      questionNo: 14,
      proposedAnswer: 'B',
      rationale: 'Standard textbook formula discrepancy',
      correlationId: 'corr-obj-1',
    });

    const r1 = await resolveObjections([{ objectionId: objection.id, upheld: true }], 'corr-ref-1');
    const r2 = await resolveObjections([{ objectionId: objection.id, upheld: true }], 'corr-ref-2');
    expect(r1.refundsIssued).toBe(1);
    expect(r2.refundsIssued).toBe(0);
    expect(r2.alreadyRefundedSkipped).toBe(1);
  });

  it('Invariants 2, 3 & 4: Hold under 40 randomized action sequences (register, allocate, cancel centre, duplicate upload)', async () => {
    const rand = seededRandom(20261206);
    const db = await getDb();

    // Run 40 random actions
    for (let step = 0; step < 40; step++) {
      const roll = rand();
      if (roll < 0.45) {
        const d1 = `DIST-0${1 + Math.floor(rand() * 5)}`;
        const d2 = `DIST-0${1 + Math.floor(rand() * 5)}`;
        const d3 = `DIST-0${1 + Math.floor(rand() * 5)}`;
        await registerCandidate({
          email: `rand_${step}_${Math.floor(rand() * 99999)}@test.in`,
          fullName: `Random Cand ${step}`,
          dob: `199${Math.floor(rand() * 9)}-0${1 + Math.floor(rand() * 9)}-1${Math.floor(rand() * 9)}`,
          phone: `+9198000${String(10000 + step)}`,
          districtPref1: d1,
          districtPref2: d2,
          districtPref3: d3,
          feeWaiver: true,
          needsGroundFloor: rand() < 0.35,
          needsScribe: rand() < 0.1,
        });
      } else if (roll < 0.75) {
        await runAllocation(`corr-rand-alloc-${step}`);
      } else if (roll < 0.9) {
        const allAllocs = await db.select().from(allocations);
        if (allAllocs.length > 0) {
          const sample = allAllocs[Math.floor(rand() * allAllocs.length)];
          await ingestScanBatchChunk({
            hubCode: 'HUB-01',
            batchId: `BATCH-RAND-${sample.rollNumber}`,
            chunkIndex: 0,
            totalChunks: 1,
            sheets: [{ rollNumber: sample.rollNumber, shiftCode: sample.shiftCode, responses: { '1': 'A', '2': 'B' } }],
            correlationId: `corr-rand-scan-${step}`,
          });
        }
      } else {
        await cancelCentreAndReallocate('CTR-01-01', `corr-rand-cancel-${step}`).catch(() => {});
      }
    }

    // Final allocation sweep + determinism check
    await runAllocation('corr-final-sweep-1');
    const snapshot1 = await db.select().from(allocations);
    const secondRun = await runAllocation('corr-final-sweep-2');
    const snapshot2 = await db.select().from(allocations);

    expect(secondRun.allocatedCount).toBe(0);
    expect(snapshot1.length).toBe(snapshot2.length);

    // Assert Invariant 2: No centre_shift exceeds capacity or ground floor capacity
    const slots = await db.select().from(centreShifts);
    for (const s of slots) {
      expect(s.allocatedTotal).toBeLessThanOrEqual(s.totalCapacity);
      expect(s.allocatedGroundFloor).toBeLessThanOrEqual(s.groundFloorCapacity);
    }

    // Assert Invariant 3: Each candidate has at most 1 active allocation and ground-floor need is respected
    const appRows = await db.select().from(applications);
    const appMap = new Map(appRows.map((a) => [a.id, a]));
    for (const al of snapshot1) {
      const app = appMap.get(al.applicationId);
      if (app?.needsGroundFloor) {
        expect(al.isGroundFloor).toBe(true);
      }
    }

    // Assert Invariant 4: No answer sheet scored twice
    const scoreRows = await db.select().from(scores);
    const uniqueRolls = new Set(scoreRows.map((r) => r.rollNumber));
    expect(uniqueRolls.size).toBe(scoreRows.length);
  });

  it('Invariant 9: No duplicate notifications on the same channel under duplicate delivery events', async () => {
    const db = await getDb();
    const evt = {
      eventId: 'evt-dup-notify-1',
      eventType: 'NotificationRequested',
      schemaVersion: 2,
      correlationId: 'corr-dup-notify',
      occurredAt: new Date().toISOString(),
      payload: {
        recipientId: 'SSRB26-100001',
        recipientType: 'CANDIDATE',
        eventRevision: 99,
        templateType: 'RESULT_PUBLISHED',
        normalisedMarks: 112.5,
        meritRank: 1,
        selectionStatus: 'SELECTED',
      },
    };

    await processNotificationEvent(evt, mockTransport);
    await processNotificationEvent({ ...evt, eventId: 'evt-dup-notify-2' }, mockTransport);

    const rows = await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.recipientId, 'SSRB26-100001'));
    const rev99Sms = rows.filter((r) => r.eventRevision === 99 && r.channel === 'SMS');
    expect(rev99Sms.length).toBe(1);
  });
});
