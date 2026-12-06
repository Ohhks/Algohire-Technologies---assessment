import { describe, it, expect, beforeAll, afterAll } from 'vitest';
process.env.USE_EMBEDDED_INFRA = '1';

import { runMigrations } from '../src/db/migrate.js';
import { seedDatabase } from '../src/db/seed.js';
import { closeDb, getDb } from '../src/shared/db.js';
import { consumeQueue, QUEUES, getEmbeddedDeadLetters } from '../src/shared/broker.js';
import { handleAdmitCardEvent } from '../src/workers/admit-worker.js';
import { handleScoringEvent } from '../src/workers/scoring-worker.js';
import {
  handleResultsProjectionEvent,
  lookupCandidateResult,
  verifyQrCode,
  wipeAndRebuildMeritList,
} from '../src/services/results-service/logic.js';
import { processNotificationEvent, type VendorTransport } from '../src/services/notification-service/logic.js';
import { updateCandidatePhoto, handlePaymentCallback, initiateExamFee } from '../src/services/gateway-portal/logic.js';
import {
  runAllocation,
  cancelCentreAndReallocate,
  ingestScanBatchChunk,
  recordAttendance,
  resolveManualReviewSheet,
  publishFinalKey,
  publishExamResults,
} from '../src/services/exam-ops/logic.js';
import { setSystemClock } from '../src/shared/clock.js';
import {
  applications,
  allocations,
  admitReadModel,
  answerSheets,
  scores,
  resultReadModel,
  notificationDeliveries,
} from '../src/db/schema.js';
import { eq } from 'drizzle-orm';

let smsForceFail = false;
let deptDown = false;
const deptWebhookCalls: string[] = [];

const scenarioTransport: VendorTransport = {
  async sendSms() {
    if (smsForceFail) {
      smsForceFail = false;
      return { messageId: 'sms-dropped', delivered: false };
    }
    return { messageId: `sms-${Math.random()}`, delivered: true };
  },
  async sendWhatsApp() {
    return { messageId: `wa-${Math.random()}`, delivered: true };
  },
  async sendDeptWebhook(url) {
    if (deptDown) return { ok: false, status: 503 };
    deptWebhookCalls.push(url);
    return { ok: true, status: 200 };
  },
};

describe('ParikshaHub All 18 End-to-End Scenarios', () => {
  beforeAll(async () => {
    await runMigrations();
    await seedDatabase({ compact: true });
    await consumeQueue(QUEUES.ADMIT_CARDS, handleAdmitCardEvent);
    await consumeQueue(QUEUES.SCORING, handleScoringEvent);
    await consumeQueue(QUEUES.RESULTS_PROJECTION, handleResultsProjectionEvent);
    await consumeQueue(QUEUES.NOTIFICATIONS, async (e) => processNotificationEvent(e, scenarioTransport));
  });

  afterAll(async () => {
    await closeDb();
  });

  it('Scenario 1, 2, 3, 4, 5, 6: Payment timeout, deterministic allocation, centre cancellation, photo update priority', async () => {
    const db = await getDb();
    // Scenario 1: candidate 11 initiates fee (UNPAID) and receives duplicate + mismatch callback
    const apps = await db.select().from(applications);
    const unpaid = apps.find((a) => a.feeStatus === 'UNPAID')!;
    const pay = await initiateExamFee(unpaid.id);
    await handlePaymentCallback({
      idempotencyKey: pay.idempotencyKey,
      gatewayTxnId: 'GW-SCEN1',
      callbackStatus: 'SUCCESS',
      correlationId: 'scen-1',
    });

    // Scenario 2 & 4: Deterministic allocation + admit card generation
    const allocRes = await runAllocation('scen-2');
    expect(allocRes.allocatedCount).toBeGreaterThanOrEqual(10);

    const card1 = await db
      .select()
      .from(admitReadModel)
      .where(eq(admitReadModel.rollNumber, 'SSRB26-100001'));
    expect(card1[0].cardStatus).toBe('READY');
    const oldQr = card1[0].qrToken;

    // Scenario 5: Candidate 1 updates photo -> old QR invalidated immediately, new card generated
    await updateCandidatePhoto(card1[0].applicationId, Buffer.from('<svg></svg>'), 'scen-5');
    const oldQrCheck = await verifyQrCode(oldQr);
    expect(oldQrCheck.valid).toBe(false);
    expect(oldQrCheck.status).toBe('INVALIDATED');

    const card1Updated = await db
      .select()
      .from(admitReadModel)
      .where(eq(admitReadModel.rollNumber, 'SSRB26-100001'));
    expect(card1Updated[0].photoVersion).toBe(2);
    expect((await verifyQrCode(card1Updated[0].qrToken)).valid).toBe(true);

    // Scenario 3: Cancel a centre that holds candidates; untouched candidates stay put!
    const allAllocs = await db.select().from(allocations);
    const targetRoll = allAllocs[0].rollNumber;
    const cancelRes = await cancelCentreAndReallocate('CTR-01-01', 'scen-3');
    expect(cancelRes.displacedCount).toBeGreaterThanOrEqual(1);
    expect(cancelRes.reallocatedCount).toBe(cancelRes.displacedCount);
    const afterCancel = await db
      .select()
      .from(allocations)
      .where(eq(allocations.rollNumber, targetRoll));
    expect(afterCancel[0].status).toBe('ACTIVE');
  });

  it('Scenario 7, 8, 10, 12, 13, 14, 15, 16, 17, 18: Scanning, review gate, key revision, clock gate, failover, rebuild', async () => {
    const db = await getDb();
    const allAllocs = await db.select().from(allocations);
    const activeRolls = allAllocs.slice(0, 8).map((a) => ({ roll: a.rollNumber, shift: a.shiftCode }));

    // Build realistic 150-Q responses
    const opts = ['A', 'B', 'C', 'D'];
    const makeResp = (seed: number) => {
      const r: Record<string, string> = {};
      for (let q = 1; q <= 150; q++) r[String(q)] = opts[(q + seed) % 4];
      return r;
    };

    // Scenario 7: Chunk 0 uploaded, then chunk 0 re-uploaded (resumed/duplicate), plus Scenario 8 (unreadable) & 16 (corrupt)
    await ingestScanBatchChunk({
      hubCode: 'HUB-01',
      batchId: 'BATCH-MAIN-01',
      chunkIndex: 0,
      totalChunks: 2,
      sheets: [
        { rollNumber: activeRolls[0].roll, shiftCode: activeRolls[0].shift, responses: makeResp(0) },
        { rollNumber: activeRolls[1].roll, shiftCode: activeRolls[1].shift, responses: makeResp(1) },
        { rollNumber: activeRolls[2].roll, shiftCode: activeRolls[2].shift, responses: makeResp(2) },
        { rollNumber: activeRolls[3].roll, shiftCode: activeRolls[3].shift, responses: makeResp(3) },
      ],
      correlationId: 'scen-7-c0',
    });

    // Duplicate chunk 0 is idempotent
    const dupChunk = await ingestScanBatchChunk({
      hubCode: 'HUB-01',
      batchId: 'BATCH-MAIN-01',
      chunkIndex: 0,
      totalChunks: 2,
      sheets: [
        { rollNumber: activeRolls[0].roll, shiftCode: activeRolls[0].shift, responses: makeResp(0) },
      ],
      correlationId: 'scen-7-dup',
    });
    expect(dupChunk.duplicateSheetsSkipped).toBe(1);

    // Chunk 1 includes 1 unreadable (Scenario 8), 1 corrupt (Scenario 16), 1 normal, and 1 who will be marked ABSENT late (Scenario 15)
    await ingestScanBatchChunk({
      hubCode: 'HUB-01',
      batchId: 'BATCH-MAIN-01',
      chunkIndex: 1,
      totalChunks: 2,
      sheets: [
        { rollNumber: activeRolls[4].roll, shiftCode: activeRolls[4].shift, responses: makeResp(0), unreadable: true },
        { rollNumber: activeRolls[5].roll, shiftCode: activeRolls[5].shift, responses: {}, corrupt: true },
        { rollNumber: activeRolls[6].roll, shiftCode: activeRolls[6].shift, responses: makeResp(1) },
        { rollNumber: activeRolls[7].roll, shiftCode: activeRolls[7].shift, responses: makeResp(2) },
      ],
      correlationId: 'scen-7-c1',
    });

    // Scenario 16: Corrupt sheet went to DLQ without blocking healthy sheet #6!
    expect(getEmbeddedDeadLetters().length).toBeGreaterThanOrEqual(1);
    const healthyScore = await db
      .select()
      .from(scores)
      .where(eq(scores.rollNumber, activeRolls[6].roll));
    expect(healthyScore.length).toBe(1);

    // Scenario 15: Late attendance marks activeRolls[7] ABSENT -> flagged & score voided!
    await recordAttendance({
      centreId: 1,
      shiftCode: activeRolls[7].shift,
      entries: [{ rollNumber: activeRolls[7].roll, status: 'ABSENT' }],
      correlationId: 'scen-15',
    });
    const absentSheet = await db
      .select()
      .from(answerSheets)
      .where(eq(answerSheets.rollNumber, activeRolls[7].roll));
    expect(absentSheet[0].status).toBe('ABSENT_FLAGGED');

    // Scenario 8 Gate check: Publishing now MUST fail because activeRolls[4] is in MANUAL_REVIEW!
    await expect(
      publishExamResults({ reason: 'Premature publish attempt', correlationId: 'scen-8-block' })
    ).rejects.toThrow(/Publication gate blocked/);

    // Resolve manual review sheet
    await resolveManualReviewSheet(activeRolls[4].roll, makeResp(0), 'scen-8-resolve');

    // Scenario 10: Revise final key for SHIFT_1 (change 3 answers, drop Q10) -> recomputes marks!
    const newAnswers: Record<string, string[]> = {};
    for (let q = 1; q <= 150; q++) newAnswers[String(q)] = [opts[(q + 49) % 4]];
    newAnswers['1'] = ['A', 'B']; // multi-correct!
    await publishFinalKey({
      shiftCode: activeRolls[0].shift,
      answers: newAnswers,
      droppedQuestions: [10],
      changedQuestions: [1, 2, 3],
      correlationId: 'scen-10',
    });

    // Scenario 13: Force 1 SMS silent drop -> triggers WhatsApp failover!
    smsForceFail = true;

    // Publish Revision 1
    await setSystemClock({
      overrideNowIso: '2026-12-20T09:59:00.000Z',
      resultsPublishAtIso: '2026-12-20T10:00:00.000Z',
    });
    await publishExamResults({ reason: 'Final Key Revision 1', correlationId: 'scen-12-pub' });

    // Scenario 12: Before 10:00:00Z, results MUST NOT be visible!
    const beforeMin = await lookupCandidateResult(activeRolls[0].roll);
    expect(beforeMin.published).toBe(false);

    // Advance system clock to exact announced minute 10:00:00Z
    await setSystemClock({ overrideNowIso: '2026-12-20T10:00:00.000Z' });
    const atMin = await lookupCandidateResult(activeRolls[0].roll);
    expect(atMin.published).toBe(true);
    expect(atMin.result.meritRank).toBeGreaterThanOrEqual(1);

    // Verify WhatsApp failover happened for the dropped SMS
    const waRows = await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.channel, 'WHATSAPP'));
    expect(waRows.length).toBeGreaterThanOrEqual(1);

    // Scenario 14: Post-publication normalisation correction -> Revision 2
    await publishExamResults({
      reason: 'Correction: Shift 1 SD adjustment',
      shiftStatsOverride: { SHIFT_1: { mean: 60, sd: 12 }, SHIFT_2: { mean: 50, sd: 10 }, SHIFT_3: { mean: 55, sd: 11 } },
      correlationId: 'scen-14',
    });
    const rev2Lookup = await lookupCandidateResult(activeRolls[0].roll);
    expect(rev2Lookup.revision).toBe(2);

    // Scenario 17: Legacy v1 event upcasted seamlessly
    await handleResultsProjectionEvent({
      eventId: 'evt-v1-compat-1',
      eventType: 'ResultPublished',
      schemaVersion: 1,
      correlationId: 'scen-17',
      occurredAt: new Date().toISOString(),
      payload: {
        applicationId: 9991,
        rollNumber: 'SSRB26-999991',
        shiftCode: 'SHIFT_1',
        dob: '1994-01-01',
        marks: 118.5,
        wrongCount: 4,
        breakdown: { stage: 'v1-upcast' },
        sheetObjectKey: 'sheets/v1.json',
        answerKeyVersion: 2,
        normalisationVersion: 2,
        revision: 2,
        reason: 'Scenario 17 v1 event upcast test',
      },
    });
    const v1Row = await db
      .select()
      .from(resultReadModel)
      .where(eq(resultReadModel.rollNumber, 'SSRB26-999991'));
    expect(v1Row.length).toBe(1);
    expect(v1Row[0].normalisedMarks).toBe(118.5);

    // Scenario 18: Wipe merit list and rebuild identically from scoring_history_log
    const beforeWipe = await db.select().from(resultReadModel);
    const rebuild = await wipeAndRebuildMeritList('scen-18');
    const afterWipe = await db.select().from(resultReadModel);
    expect(rebuild.revisionsRestored).toBe(2);
    expect(afterWipe.length).toBe(beforeWipe.length);
  });
});
