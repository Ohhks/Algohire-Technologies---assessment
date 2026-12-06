import { fileURLToPath } from 'node:url';
import { eq, and, desc, inArray } from 'drizzle-orm';
import { getDb } from '../shared/db.js';
import { answerSheets, answerKeys, scores, attendanceRecords } from '../db/schema.js';
import { scoreResponsesAgainstKey } from '../services/exam-ops/logic.js';
import { consumeQueue, QUEUES } from '../shared/broker.js';
import type { EventEnvelope } from '../shared/events.js';
import { runMigrations } from '../db/migrate.js';

/**
 * Scores a single sheet idempotently against the latest answer key for its shift.
 * Preserves provisionalMarks when re-scoring against a FINAL key so candidates can inspect why marks changed!
 */
export async function scoreSingleSheetByRoll(rollNumber: string): Promise<void> {
  const db = await getDb();
  const sheetRows = await db
    .select()
    .from(answerSheets)
    .where(eq(answerSheets.rollNumber, rollNumber));
  if (sheetRows.length === 0) return;
  const sheet = sheetRows[0];

  // Respect attendance & quarantine gates
  const attRows = await db
    .select()
    .from(attendanceRecords)
    .where(eq(attendanceRecords.rollNumber, rollNumber));
  if (attRows[0]?.status === 'ABSENT' || sheet.status === 'ABSENT_FLAGGED') {
    await db
      .update(answerSheets)
      .set({ status: 'ABSENT_FLAGGED', updatedAt: new Date() })
      .where(eq(answerSheets.id, sheet.id));
    await db.delete(scores).where(eq(scores.rollNumber, rollNumber));
    return;
  }

  if (sheet.status === 'MANUAL_REVIEW' || sheet.status === 'CORRUPT_QUARANTINED') return;

  const keys = await db
    .select()
    .from(answerKeys)
    .where(eq(answerKeys.shiftCode, sheet.shiftCode))
    .orderBy(desc(answerKeys.version))
    .limit(1);
  if (keys.length === 0) throw new Error(`No answer key found for ${sheet.shiftCode}`);
  const key = keys[0];

  const existingScores = await db
    .select()
    .from(scores)
    .where(eq(scores.applicationId, sheet.applicationId));

  // Idempotency guard: if already scored at this exact key version, do not re-score!
  if (existingScores.length > 0 && existingScores[0].answerKeyVersion >= key.version) {
    return;
  }

  const res = scoreResponsesAgainstKey(
    sheet.responses || {},
    key.answers,
    key.droppedQuestions || []
  );

  const prevProvisional =
    existingScores[0]?.rawMarks ?? (key.stage === 'PROVISIONAL' ? res.rawMarks : null);

  const breakdown = {
    provisionalMarks: prevProvisional,
    finalMarks: res.rawMarks,
    delta: prevProvisional !== null ? Math.round((res.rawMarks - prevProvisional) * 100) / 100 : 0,
    correctCount: res.correctCount,
    wrongCount: res.wrongCount,
    blankCount: res.blankCount,
    changedQuestions: key.changedQuestions || [],
    droppedQuestions: key.droppedQuestions || [],
    stage: key.stage,
  };

  await db.transaction(async (tx) => {
    await tx
      .insert(scores)
      .values({
        applicationId: sheet.applicationId,
        rollNumber: sheet.rollNumber,
        shiftCode: sheet.shiftCode,
        answerKeyVersion: key.version,
        normalisationVersion: 0,
        rawMarks: res.rawMarks,
        normalisedMarks: res.rawMarks,
        correctCount: res.correctCount,
        wrongCount: res.wrongCount,
        blankCount: res.blankCount,
        breakdown,
      })
      .onConflictDoUpdate({
        target: scores.applicationId,
        set: {
          answerKeyVersion: key.version,
          rawMarks: res.rawMarks,
          normalisedMarks: res.rawMarks,
          correctCount: res.correctCount,
          wrongCount: res.wrongCount,
          blankCount: res.blankCount,
          breakdown,
          computedAt: new Date(),
        },
      });

    await tx
      .update(answerSheets)
      .set({
        status: key.stage === 'FINAL' ? 'SCORED_FINAL' : 'SCORED_PROVISIONAL',
        updatedAt: new Date(),
      })
      .where(eq(answerSheets.id, sheet.id));
  });
}

/**
 * Handles SheetUploaded (including corrupt quarantine -> DLQ) and KeyRevised (bulk re-scoring).
 */
export async function handleScoringEvent(event: EventEnvelope): Promise<void> {
  const db = await getDb();
  const p = event.payload;

  if (event.eventType === 'SheetUploaded') {
    const rollNumber = String(p.rollNumber);
    if (p.corrupt) {
      await db
        .update(answerSheets)
        .set({
          status: 'CORRUPT_QUARANTINED',
          reviewReason: 'Corrupt sheet image checksum/header — moved to DLQ',
          updatedAt: new Date(),
        })
        .where(eq(answerSheets.rollNumber, rollNumber));
      // Throw so RabbitMQ sends this message straight to q.scoring.dlq without blocking healthy sheets!
      throw new Error(`Corrupt OMR sheet quarantined for ${rollNumber}`);
    }
    await scoreSingleSheetByRoll(rollNumber);
    return;
  }

  if (event.eventType === 'KeyRevised') {
    const shiftCode = String(p.shiftCode);
    const affectedSheets = await db
      .select({ rollNumber: answerSheets.rollNumber })
      .from(answerSheets)
      .where(
        and(
          eq(answerSheets.shiftCode, shiftCode),
          inArray(answerSheets.status, ['UPLOADED', 'SCORED_PROVISIONAL', 'SCORED_FINAL'])
        )
      );
    for (const s of affectedSheets) {
      await scoreSingleSheetByRoll(s.rollNumber);
    }
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  (async () => {
    await runMigrations();
    await consumeQueue(QUEUES.SCORING, handleScoringEvent, 5);
    console.log('[scoring-worker] Consuming q.scoring...');
  })();
}
