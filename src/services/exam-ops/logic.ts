import crypto from 'node:crypto';
import { eq, and, asc, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../shared/db.js';
import {
  applications,
  users,
  centres,
  centreShifts,
  allocations,
  admitCards,
  uploadBatches,
  answerSheets,
  attendanceRecords,
  answerKeys,
  normalisationConfigs,
  scores,
} from '../../db/schema.js';
import { recordOutboxEvent, maybeFlushEmbedded } from '../../shared/outbox.js';
import { putObject } from '../../shared/storage.js';
import { signQrToken } from '../../shared/security.js';
import { config } from '../../shared/config.js';

export interface CandidateInputForAllocation {
  applicationId: number;
  rollNumber: string;
  candidateName: string;
  dob: string;
  districtPref1: string;
  districtPref2: string;
  districtPref3: string;
  needsGroundFloor: boolean;
  needsScribe: boolean;
  photoVersion: number;
  appliedAt: Date;
}

/**
 * Pure scoring helper: +1 correct (supports multi-correct), -0.25 wrong, 0 blank, +1 dropped.
 */
export function scoreResponsesAgainstKey(
  responses: Record<string, string>,
  keyAnswers: Record<string, string[]>,
  droppedQuestions: number[]
) {
  const droppedSet = new Set(droppedQuestions);
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let rawMarks = 0;
  const perQuestionDiff: { q: number; response: string | null; accepted: string[]; mark: number; dropped: boolean }[] = [];

  for (let q = 1; q <= config.examRules.questionsPerShift; q++) {
    const resp = responses[String(q)] || null;
    const accepted = keyAnswers[String(q)] || [];
    const isDropped = droppedSet.has(q);

    let mark = 0;
    if (isDropped) {
      mark = config.examRules.correctMark;
      correctCount++;
    } else if (!resp) {
      mark = 0;
      blankCount++;
    } else if (accepted.includes(resp)) {
      mark = config.examRules.correctMark;
      correctCount++;
    } else {
      mark = config.examRules.wrongPenalty;
      wrongCount++;
    }
    rawMarks += mark;
    if (isDropped || resp !== null) {
      perQuestionDiff.push({ q, response: resp, accepted, mark, dropped: isDropped });
    }
  }

  return {
    rawMarks: Math.round(rawMarks * 100) / 100,
    correctCount,
    wrongCount,
    blankCount,
    perQuestionDiffCount: perQuestionDiff.length,
  };
}

/**
 * Pure normalisation formula from PDF Page 3:
 * normalised = (raw - shiftMean) / shiftSd * overallSd + overallMean, rounded to 2 decimal places.
 */
export function computeNormalisedMark(
  raw: number,
  shiftMean: number,
  shiftSd: number,
  overallMean: number,
  overallSd: number
): number {
  if (shiftSd === 0) return Math.round(overallMean * 100) / 100;
  const val = ((raw - shiftMean) / shiftSd) * overallSd + overallMean;
  return Math.round(val * 100) / 100;
}

/**
 * Scenario 2 & Invariants 2, 3:
 * Deterministic, capacity-safe seat allocation.
 * Running again on the exact same data produces the exact same allocation.
 */
export async function runAllocation(correlationId: string, candidateIds?: number[]) {
  const db = await getDb();

  // Read confirmed applicants sorted deterministically by (appliedAt ASC, id ASC)
  const confirmedRows = await db
    .select({
      applicationId: applications.id,
      rollNumber: applications.rollNumber,
      candidateName: users.fullName,
      dob: users.dob,
      districtPref1: applications.districtPref1,
      districtPref2: applications.districtPref2,
      districtPref3: applications.districtPref3,
      needsGroundFloor: applications.needsGroundFloor,
      needsScribe: applications.needsScribe,
      photoVersion: applications.photoVersion,
      appliedAt: applications.appliedAt,
    })
    .from(applications)
    .innerJoin(users, eq(applications.userId, users.id))
    .where(eq(applications.status, 'CONFIRMED'))
    .orderBy(asc(applications.appliedAt), asc(applications.id));

  const targetCandidates = candidateIds
    ? confirmedRows.filter((c) => candidateIds.includes(c.applicationId))
    : confirmedRows;

  let allocatedCount = 0;
  let skippedExisting = 0;

  await db.transaction(async (tx) => {
    const activeCentres = await tx
      .select()
      .from(centres)
      .where(eq(centres.status, 'ACTIVE'))
      .orderBy(asc(centres.id));

    const slots = await tx
      .select()
      .from(centreShifts)
      .orderBy(asc(centreShifts.centreId), asc(centreShifts.shiftCode));

    const centreMap = new Map(activeCentres.map((c) => [c.id, c]));

    for (const cand of targetCandidates) {
      const existingAlloc = await tx
        .select()
        .from(allocations)
        .where(eq(allocations.applicationId, cand.applicationId));

      if (existingAlloc.length > 0 && existingAlloc[0].status === 'ACTIVE') {
        skippedExisting++;
        continue;
      }

      const prefs = [cand.districtPref1, cand.districtPref2, cand.districtPref3];
      let chosenSlot: (typeof slots)[number] | null = null;
      let chosenCentre: (typeof activeCentres)[number] | null = null;

      // Try preferred districts first, then any active district deterministically
      const districtOrder = [...prefs, ...Array.from(new Set(activeCentres.map((c) => c.districtCode)))];

      for (const dist of districtOrder) {
        for (const slot of slots) {
          const ctr = centreMap.get(slot.centreId);
          if (!ctr || ctr.districtCode !== dist) continue;
          const hasTotalRoom = slot.allocatedTotal < slot.totalCapacity;
          const hasGfRoom = !cand.needsGroundFloor || slot.allocatedGroundFloor < slot.groundFloorCapacity;
          if (hasTotalRoom && hasGfRoom) {
            chosenSlot = slot;
            chosenCentre = ctr;
            break;
          }
        }
        if (chosenSlot) break;
      }

      if (!chosenSlot || !chosenCentre) {
        throw new Error(`No available seat capacity for candidate ${cand.rollNumber}`);
      }

      // Atomic capacity check update at DB level (Invariant 2)
      const gfInc = cand.needsGroundFloor ? 1 : 0;
      const updatedSlots = await tx
        .update(centreShifts)
        .set({
          allocatedTotal: sql`${centreShifts.allocatedTotal} + 1`,
          allocatedGroundFloor: sql`${centreShifts.allocatedGroundFloor} + ${gfInc}`,
        })
        .where(
          and(
            eq(centreShifts.id, chosenSlot.id),
            sql`${centreShifts.allocatedTotal} < ${centreShifts.totalCapacity}`,
            cand.needsGroundFloor
              ? sql`${centreShifts.allocatedGroundFloor} < ${centreShifts.groundFloorCapacity}`
              : sql`true`
          )
        )
        .returning();

      if (updatedSlots.length === 0) {
        throw new Error(`Capacity race prevented overfill at centre ${chosenCentre.code}`);
      }

      // Update in-memory slot mirror so subsequent candidates in the same loop see updated counts
      chosenSlot.allocatedTotal = updatedSlots[0].allocatedTotal;
      chosenSlot.allocatedGroundFloor = updatedSlots[0].allocatedGroundFloor;

      const seatNo = updatedSlots[0].allocatedTotal;
      const nextVersion = existingAlloc.length > 0 ? existingAlloc[0].allocationVersion + 1 : 1;

      if (existingAlloc.length > 0) {
        await tx
          .update(allocations)
          .set({
            districtCode: chosenCentre.districtCode,
            centreId: chosenCentre.id,
            centreName: chosenCentre.name,
            shiftCode: chosenSlot.shiftCode,
            seatNo,
            isGroundFloor: cand.needsGroundFloor,
            hasScribe: cand.needsScribe,
            allocationVersion: nextVersion,
            status: 'ACTIVE',
            allocatedAt: new Date(),
          })
          .where(eq(allocations.id, existingAlloc[0].id));
      } else {
        await tx.insert(allocations).values({
          applicationId: cand.applicationId,
          rollNumber: cand.rollNumber,
          candidateName: cand.candidateName,
          dob: cand.dob,
          districtCode: chosenCentre.districtCode,
          centreId: chosenCentre.id,
          centreName: chosenCentre.name,
          shiftCode: chosenSlot.shiftCode,
          seatNo,
          isGroundFloor: cand.needsGroundFloor,
          hasScribe: cand.needsScribe,
          allocationVersion: nextVersion,
          status: 'ACTIVE',
        });
      }

      const qrToken = signQrToken(cand.rollNumber, nextVersion, cand.photoVersion);
      await tx.insert(admitCards).values({
        applicationId: cand.applicationId,
        rollNumber: cand.rollNumber,
        allocationVersion: nextVersion,
        photoVersion: cand.photoVersion,
        qrToken,
        status: 'PENDING',
      });

      await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
        eventType: 'CandidateAllocated',
        correlationId,
        payload: {
          applicationId: cand.applicationId,
          rollNumber: cand.rollNumber,
          candidateName: cand.candidateName,
          centreId: chosenCentre.id,
          centreName: chosenCentre.name,
          districtCode: chosenCentre.districtCode,
          shiftCode: chosenSlot.shiftCode,
          seatNo,
          isGroundFloor: cand.needsGroundFloor,
          hasScribe: cand.needsScribe,
          allocationVersion: nextVersion,
          photoVersion: cand.photoVersion,
          qrToken,
        },
      });

      await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
        eventType: 'AdmitCardRequested',
        correlationId,
        payload: {
          applicationId: cand.applicationId,
          rollNumber: cand.rollNumber,
          allocationVersion: nextVersion,
          photoVersion: cand.photoVersion,
          qrToken,
          priority: existingAlloc.length > 0 ? 1 : 10,
        },
      });

      allocatedCount++;
    }
  });

  await maybeFlushEmbedded();
  return { allocatedCount, skippedExisting };
}

/**
 * Scenario 3: Centre cancels 3 days before exam.
 * Moves ONLY candidates at the cancelled centre without disturbing anyone else,
 * invalidates old admit cards & QR codes, reissues new cards at priority 1, and notifies each once.
 */
export async function cancelCentreAndReallocate(centreCode: string, correlationId: string) {
  const db = await getDb();
  const ctrRows = await db.select().from(centres).where(eq(centres.code, centreCode));
  if (ctrRows.length === 0) {
    throw Object.assign(new Error(`Centre ${centreCode} not found`), { statusCode: 404 });
  }
  const ctr = ctrRows[0];
  let displacedIds: number[] = [];

  await db.transaction(async (tx) => {
    await tx.update(centres).set({ status: 'CANCELLED' }).where(eq(centres.id, ctr.id));

    const affected = await tx
      .select()
      .from(allocations)
      .where(and(eq(allocations.centreId, ctr.id), eq(allocations.status, 'ACTIVE')));

    displacedIds = affected.map((a) => a.applicationId);

    for (const a of affected) {
      await tx.update(allocations).set({ status: 'DISPLACED' }).where(eq(allocations.id, a.id));

      const oldCards = await tx
        .select()
        .from(admitCards)
        .where(and(eq(admitCards.applicationId, a.applicationId), eq(admitCards.status, 'ACTIVE')));

      await tx
        .update(admitCards)
        .set({ status: 'INVALIDATED' })
        .where(eq(admitCards.applicationId, a.applicationId));

      for (const old of oldCards) {
        await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
          eventType: 'AdmitCardInvalidated',
          correlationId,
          payload: {
            rollNumber: a.rollNumber,
            qrToken: old.qrToken,
            reason: `Centre ${centreCode} cancelled`,
          },
        });
      }
    }
  });

  await maybeFlushEmbedded();
  const realloc = displacedIds.length > 0 ? await runAllocation(correlationId, displacedIds) : { allocatedCount: 0, skippedExisting: 0 };

  // Emit single notification event for each displaced candidate
  if (displacedIds.length > 0) {
    await db.transaction(async (tx) => {
      const updatedAllocs = await tx
        .select()
        .from(allocations)
        .where(inArray(allocations.applicationId, displacedIds));
      for (const a of updatedAllocs) {
        await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
          eventType: 'CentreCancelled',
          correlationId,
          payload: {
            recipientId: a.rollNumber,
            recipientType: 'CANDIDATE',
            eventRevision: a.allocationVersion,
            templateType: 'CENTRE_REASSIGNED',
            centreName: a.centreName,
            shiftCode: a.shiftCode,
            seatNo: a.seatNo,
          },
        });
      }
    });
    await maybeFlushEmbedded();
  }

  return {
    cancelledCentre: centreCode,
    displacedCount: displacedIds.length,
    reallocatedCount: realloc.allocatedCount,
  };
}

export interface SheetUploadItem {
  rollNumber: string;
  shiftCode: string;
  responses: Record<string, string>;
  corrupt?: boolean;
  unreadable?: boolean;
  reviewReason?: string;
}

/**
 * Scenario 7, 8, 15, 16:
 * Resumable chunked hub upload with duplicate batch idempotency,
 * corrupt sheet isolation, unreadable review routing, and late attendance checks.
 */
export async function ingestScanBatchChunk(params: {
  hubCode: string;
  batchId: string;
  chunkIndex: number;
  totalChunks: number;
  sheets: SheetUploadItem[];
  correlationId: string;
}) {
  const db = await getDb();
  let insertedSheets = 0;
  let duplicateSheetsSkipped = 0;
  let flaggedAbsent = 0;
  let sentToReview = 0;

  await db.transaction(async (tx) => {
    const existingBatch = await tx
      .select()
      .from(uploadBatches)
      .where(eq(uploadBatches.batchId, params.batchId));

    if (existingBatch.length > 0) {
      const received = existingBatch[0].receivedChunks || [];
      if (received.includes(params.chunkIndex)) {
        // Chunk already processed — idempotent resume!
        duplicateSheetsSkipped = params.sheets.length;
        return;
      }
      const nextChunks = Array.from(new Set([...received, params.chunkIndex])).sort((a, b) => a - b);
      await tx
        .update(uploadBatches)
        .set({
          receivedChunks: nextChunks,
          status: nextChunks.length >= params.totalChunks ? 'COMPLETED' : 'IN_PROGRESS',
        })
        .where(eq(uploadBatches.id, existingBatch[0].id));
    } else {
      const nextChunks = [params.chunkIndex];
      await tx.insert(uploadBatches).values({
        hubCode: params.hubCode,
        batchId: params.batchId,
        totalChunks: params.totalChunks,
        receivedChunks: nextChunks,
        status: nextChunks.length >= params.totalChunks ? 'COMPLETED' : 'IN_PROGRESS',
      });
    }

    for (const s of params.sheets) {
      const existingSheet = await tx
        .select()
        .from(answerSheets)
        .where(eq(answerSheets.rollNumber, s.rollNumber));

      if (existingSheet.length > 0) {
        duplicateSheetsSkipped++;
        continue;
      }

      const allocRows = await tx
        .select()
        .from(allocations)
        .where(eq(allocations.rollNumber, s.rollNumber));
      const appId = allocRows[0]?.applicationId ?? Number(s.rollNumber.replace(/\D/g, '')) % 100000;

      const sheetKey = `sheets/${s.shiftCode}/${s.rollNumber}.json`;
      const bodyStr = JSON.stringify({ rollNumber: s.rollNumber, responses: s.responses, corrupt: s.corrupt });
      const checksum = crypto.createHash('sha256').update(bodyStr).digest('hex');
      await putObject(sheetKey, bodyStr, 'application/json');

      // Check if attendance already recorded ABSENT before sheet arrived
      const attRows = await tx
        .select()
        .from(attendanceRecords)
        .where(eq(attendanceRecords.rollNumber, s.rollNumber));
      const isAbsent = attRows[0]?.status === 'ABSENT';

      let initialStatus = 'UPLOADED';
      if (isAbsent) {
        initialStatus = 'ABSENT_FLAGGED';
        flaggedAbsent++;
      } else if (s.unreadable) {
        initialStatus = 'MANUAL_REVIEW';
        sentToReview++;
      }

      await tx.insert(answerSheets).values({
        applicationId: appId,
        rollNumber: s.rollNumber,
        shiftCode: s.shiftCode,
        hubCode: params.hubCode,
        batchId: params.batchId,
        sheetObjectKey: sheetKey,
        sheetChecksum: checksum,
        status: initialStatus,
        responses: s.responses,
        reviewReason: s.reviewReason ?? (s.unreadable ? 'OMR bubble smudge / skew > 8 deg' : null),
      });

      insertedSheets++;

      if (!isAbsent && !s.unreadable) {
        await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
          eventType: 'SheetUploaded',
          correlationId: params.correlationId,
          payload: {
            rollNumber: s.rollNumber,
            applicationId: appId,
            shiftCode: s.shiftCode,
            sheetObjectKey: sheetKey,
            corrupt: Boolean(s.corrupt),
          },
        });
      }
    }
  });

  await maybeFlushEmbedded();
  return { insertedSheets, duplicateSheetsSkipped, flaggedAbsent, sentToReview };
}

/**
 * Scenario 15: Attendance arrives late and out of order from an offline centre.
 * If a candidate is marked ABSENT and their sheet was already uploaded/scored, flag it and void the score!
 */
export async function recordAttendance(params: {
  centreId: number;
  shiftCode: string;
  entries: { rollNumber: string; status: 'PRESENT' | 'ABSENT' }[];
  correlationId: string;
}) {
  const db = await getDb();
  let flaggedSheets = 0;

  await db.transaction(async (tx) => {
    for (const e of params.entries) {
      await tx
        .insert(attendanceRecords)
        .values({
          centreId: params.centreId,
          shiftCode: params.shiftCode,
          rollNumber: e.rollNumber,
          status: e.status,
        })
        .onConflictDoUpdate({
          target: attendanceRecords.rollNumber,
          set: { status: e.status, recordedAt: new Date() },
        });

      if (e.status === 'ABSENT') {
        const sheets = await tx
          .select()
          .from(answerSheets)
          .where(eq(answerSheets.rollNumber, e.rollNumber));
        if (sheets.length > 0 && sheets[0].status !== 'ABSENT_FLAGGED') {
          await tx
            .update(answerSheets)
            .set({ status: 'ABSENT_FLAGGED', reviewReason: 'Marked ABSENT in late centre attendance', updatedAt: new Date() })
            .where(eq(answerSheets.id, sheets[0].id));
          await tx.delete(scores).where(eq(scores.rollNumber, e.rollNumber));
          flaggedSheets++;
        }
        await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
          eventType: 'AttendanceRecorded',
          correlationId: params.correlationId,
          payload: { rollNumber: e.rollNumber, status: 'ABSENT' },
        });
      }
    }
  });

  await maybeFlushEmbedded();
  return { recorded: params.entries.length, flaggedSheets };
}

/**
 * Scenario 8: Resolve human-review sheet with verified bubble responses, then enqueue scoring.
 */
export async function resolveManualReviewSheet(
  rollNumber: string,
  verifiedResponses: Record<string, string>,
  correlationId: string
) {
  const db = await getDb();
  await db.transaction(async (tx) => {
    const sheets = await tx
      .select()
      .from(answerSheets)
      .where(eq(answerSheets.rollNumber, rollNumber));
    if (sheets.length === 0) {
      throw Object.assign(new Error(`Sheet ${rollNumber} not found`), { statusCode: 404 });
    }
    await tx
      .update(answerSheets)
      .set({
        responses: verifiedResponses,
        status: 'UPLOADED',
        reviewReason: 'Resolved by human reviewer',
        updatedAt: new Date(),
      })
      .where(eq(answerSheets.id, sheets[0].id));

    await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
      eventType: 'SheetUploaded',
      correlationId,
      payload: {
        rollNumber,
        applicationId: sheets[0].applicationId,
        shiftCode: sheets[0].shiftCode,
        sheetObjectKey: sheets[0].sheetObjectKey,
        corrupt: false,
      },
    });
  });
  await maybeFlushEmbedded();
  return { rollNumber, status: 'QUEUED_FOR_SCORING' };
}

/**
 * Scenario 10: Publish revised/final answer key (changes answers, adds multi-correct, drops questions).
 * Re-scores every affected sheet idempotently!
 */
export async function publishFinalKey(params: {
  shiftCode: string;
  answers: Record<string, string[]>;
  droppedQuestions: number[];
  changedQuestions: number[];
  correlationId: string;
}) {
  const db = await getDb();
  const existingKeys = await db
    .select()
    .from(answerKeys)
    .where(eq(answerKeys.shiftCode, params.shiftCode));
  const nextVersion = existingKeys.reduce((max, k) => Math.max(max, k.version), 0) + 1;

  await db.transaction(async (tx) => {
    await tx.insert(answerKeys).values({
      shiftCode: params.shiftCode,
      version: nextVersion,
      stage: 'FINAL',
      answers: params.answers,
      droppedQuestions: params.droppedQuestions,
      changedQuestions: params.changedQuestions,
    });

    await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
      eventType: 'KeyRevised',
      correlationId: params.correlationId,
      payload: {
        shiftCode: params.shiftCode,
        keyVersion: nextVersion,
        droppedQuestions: params.droppedQuestions,
        changedQuestions: params.changedQuestions,
      },
    });
  });

  await maybeFlushEmbedded();
  return { shiftCode: params.shiftCode, keyVersion: nextVersion, stage: 'FINAL' };
}

/**
 * Computes normalisation across all scored shifts, checks Publication Gate (Invariant 6),
 * and emits ResultPublished events for every scored candidate!
 */
export async function publishExamResults(params: {
  reason: string;
  revisionOverride?: number;
  shiftStatsOverride?: Record<string, { mean: number; sd: number }>;
  correlationId: string;
}) {
  const db = await getDb();

  // Invariant 6 Gate: Cannot publish while any active sheet is waiting in UPLOADED or MANUAL_REVIEW
  const blockingSheets = await db
    .select()
    .from(answerSheets)
    .where(inArray(answerSheets.status, ['UPLOADED', 'MANUAL_REVIEW']));
  if (blockingSheets.length > 0) {
    throw Object.assign(
      new Error(
        `Publication gate blocked: ${blockingSheets.length} sheet(s) still pending scoring or manual review.`
      ),
      { statusCode: 409 }
    );
  }

  const allScores = await db.select().from(scores);
  if (allScores.length === 0) {
    throw Object.assign(new Error('No scored sheets available to publish'), { statusCode: 400 });
  }

  // Compute shift mean and SD from real scored sheets
  const byShift = new Map<string, number[]>();
  for (const s of allScores) {
    const arr = byShift.get(s.shiftCode) || [];
    arr.push(s.rawMarks);
    byShift.set(s.shiftCode, arr);
  }

  const calcMeanSd = (vals: number[]) => {
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
    return { mean: Math.round(mean * 1000) / 1000, sd: Math.round(Math.sqrt(variance) * 1000) / 1000 };
  };

  const shiftStats: Record<string, { mean: number; sd: number }> = {};
  for (const [shiftCode, vals] of byShift.entries()) {
    shiftStats[shiftCode] = params.shiftStatsOverride?.[shiftCode] ?? calcMeanSd(vals);
  }
  const overall = calcMeanSd(allScores.map((s) => s.rawMarks));

  const existingNorms = await db.select().from(normalisationConfigs);
  const nextNormVersion = existingNorms.reduce((m, n) => Math.max(m, n.version), 0) + 1;
  const nextRevision =
    params.revisionOverride ??
    existingNorms.reduce((m, n) => Math.max(m, n.examRevision), 0) + 1;

  await db.transaction(async (tx) => {
    await tx.insert(normalisationConfigs).values({
      version: nextNormVersion,
      examRevision: nextRevision,
      shiftStats,
      overallMean: overall.mean,
      overallSd: overall.sd,
      reason: params.reason,
    });

    const allocs = await tx.select().from(allocations);
    const allocMap = new Map(allocs.map((a) => [a.applicationId, a]));
    const sheets = await tx.select().from(answerSheets);
    const sheetMap = new Map(sheets.map((s) => [s.rollNumber, s]));

    for (const s of allScores) {
      const st = shiftStats[s.shiftCode] || { mean: overall.mean, sd: overall.sd };
      const norm = computeNormalisedMark(s.rawMarks, st.mean, st.sd, overall.mean, overall.sd);

      await tx
        .update(scores)
        .set({ normalisationVersion: nextNormVersion, normalisedMarks: norm })
        .where(eq(scores.id, s.id));

      const alloc = allocMap.get(s.applicationId);
      const sheet = sheetMap.get(s.rollNumber);

      await recordOutboxEvent(tx as unknown as typeof db, 'ops', {
        eventType: 'ResultPublished',
        correlationId: params.correlationId,
        payload: {
          applicationId: s.applicationId,
          rollNumber: s.rollNumber,
          shiftCode: s.shiftCode,
          dob: alloc?.dob ?? '1995-01-01',
          rawMarks: s.rawMarks,
          normalisedMarks: norm,
          wrongCount: s.wrongCount,
          provisionalMarks: (s.breakdown as Record<string, unknown>)?.provisionalMarks ?? s.rawMarks,
          breakdown: s.breakdown,
          sheetObjectKey: sheet?.sheetObjectKey ?? `sheets/${s.rollNumber}.json`,
          answerKeyVersion: s.answerKeyVersion,
          normalisationVersion: nextNormVersion,
          revision: nextRevision,
          reason: params.reason,
        },
      });
    }
  });

  await maybeFlushEmbedded();
  return {
    revision: nextRevision,
    normalisationVersion: nextNormVersion,
    candidatesPublished: allScores.length,
    overallMean: overall.mean,
    overallSd: overall.sd,
    shiftStats,
  };
}
