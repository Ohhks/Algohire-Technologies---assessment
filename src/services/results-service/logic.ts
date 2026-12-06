import { eq, desc, asc, and } from 'drizzle-orm';
import { getDb } from '../../shared/db.js';
import {
  admitReadModel,
  qrRegistry,
  meritSnapshots,
  resultReadModel,
  scoringHistoryLog,
  systemClock,
  departments,
  processedEvents,
} from '../../db/schema.js';
import { cache } from '../../shared/redis.js';
import { getClockState } from '../../shared/clock.js';
import { getObject } from '../../shared/storage.js';
import { publishEvent } from '../../shared/broker.js';
import { upcastEvent, type EventEnvelope } from '../../shared/events.js';

/**
 * Computes deterministic merit ranks and department selections from a set of scored candidates.
 * PDF Page 4: "ranked by normalised marks. Ties broken by fewer wrong answers, then by earlier date of birth."
 */
export function rankAndAssignDepartments<
  T extends {
    applicationId: number;
    normalisedMarks: number;
    wrongCount: number;
    dob: string;
  }
>(
  entries: T[],
  deptVacancies: { code: string; postTitle: string; vacancies: number }[]
) {
  const sorted = [...entries].sort((a, b) => {
    if (b.normalisedMarks !== a.normalisedMarks) return b.normalisedMarks - a.normalisedMarks;
    if (a.wrongCount !== b.wrongCount) return a.wrongCount - b.wrongCount;
    if (a.dob !== b.dob) return a.dob.localeCompare(b.dob); // Earlier DOB (smaller YYYY-MM-DD) wins
    return a.applicationId - b.applicationId;
  });

  let deptIdx = 0;
  let remainingInDept = deptVacancies[0]?.vacancies ?? 0;

  return sorted.map((item, idx) => {
    const meritRank = idx + 1;
    let selectionStatus = 'NOT_SELECTED';
    let selectedDepartmentCode: string | null = null;
    let selectedPost: string | null = null;

    while (deptIdx < deptVacancies.length && remainingInDept <= 0) {
      deptIdx++;
      remainingInDept = deptVacancies[deptIdx]?.vacancies ?? 0;
    }

    if (deptIdx < deptVacancies.length && remainingInDept > 0) {
      selectionStatus = 'SELECTED';
      selectedDepartmentCode = deptVacancies[deptIdx].code;
      selectedPost = deptVacancies[deptIdx].postTitle;
      remainingInDept--;
    }

    return {
      ...item,
      meritRank,
      selectionStatus,
      selectedDepartmentCode,
      selectedPost,
    };
  });
}

/**
 * Handles events arriving on `q.results-projection` idempotently.
 */
export async function handleResultsProjectionEvent(rawEvent: EventEnvelope): Promise<void> {
  const event = upcastEvent(rawEvent);
  const db = await getDb();

  // Consumer idempotency check
  const already = await db
    .select()
    .from(processedEvents)
    .where(
      and(
        eq(processedEvents.consumerName, 'results-projection'),
        eq(processedEvents.eventId, event.eventId)
      )
    );
  if (already.length > 0) return;

  const p = event.payload;

  if (event.eventType === 'CandidateAllocated') {
    const rollNumber = String(p.rollNumber);
    await db
      .insert(admitReadModel)
      .values({
        rollNumber,
        applicationId: Number(p.applicationId),
        candidateName: String(p.candidateName),
        centreName: String(p.centreName),
        districtCode: String(p.districtCode),
        shiftCode: String(p.shiftCode),
        seatNo: Number(p.seatNo),
        isGroundFloor: Boolean(p.isGroundFloor),
        hasScribe: Boolean(p.hasScribe),
        photoVersion: Number(p.photoVersion),
        allocationVersion: Number(p.allocationVersion),
        qrToken: String(p.qrToken),
        qrStatus: 'VALID',
        cardStatus: 'QUEUED',
      })
      .onConflictDoUpdate({
        target: admitReadModel.rollNumber,
        set: {
          centreName: String(p.centreName),
          districtCode: String(p.districtCode),
          shiftCode: String(p.shiftCode),
          seatNo: Number(p.seatNo),
          isGroundFloor: Boolean(p.isGroundFloor),
          hasScribe: Boolean(p.hasScribe),
          photoVersion: Number(p.photoVersion),
          allocationVersion: Number(p.allocationVersion),
          qrToken: String(p.qrToken),
          qrStatus: 'VALID',
          cardStatus: 'QUEUED',
          updatedAt: new Date(),
        },
      });

    await db
      .insert(qrRegistry)
      .values({
        qrToken: String(p.qrToken),
        rollNumber,
        centreName: String(p.centreName),
        shiftCode: String(p.shiftCode),
        status: 'VALID',
      })
      .onConflictDoUpdate({
        target: qrRegistry.qrToken,
        set: { status: 'VALID', reason: null, updatedAt: new Date() },
      });
    await cache.del(`admit:${rollNumber}`);
  }

  if (event.eventType === 'AdmitCardGenerated') {
    const rollNumber = String(p.rollNumber);
    const qrToken = String(p.qrToken);
    await db
      .update(admitReadModel)
      .set({
        pdfObjectKey: String(p.pdfObjectKey),
        qrToken,
        qrStatus: 'VALID',
        photoVersion: Number(p.photoVersion),
        allocationVersion: Number(p.allocationVersion),
        cardStatus: 'READY',
        updatedAt: new Date(),
      })
      .where(eq(admitReadModel.rollNumber, rollNumber));

    await db
      .insert(qrRegistry)
      .values({
        qrToken,
        rollNumber,
        centreName: String(p.centreName || 'Assigned Centre'),
        shiftCode: String(p.shiftCode || 'SHIFT_1'),
        status: 'VALID',
      })
      .onConflictDoUpdate({
        target: qrRegistry.qrToken,
        set: { status: 'VALID', updatedAt: new Date() },
      });

    await cache.del(`admit:${rollNumber}`);
    await cache.del(`qr:${qrToken}`);
  }

  if (event.eventType === 'AdmitCardInvalidated') {
    const qrToken = String(p.qrToken);
    const rollNumber = String(p.rollNumber);
    const reason = String(p.reason || 'Superseded');
    await db
      .update(qrRegistry)
      .set({ status: 'INVALIDATED', reason, updatedAt: new Date() })
      .where(eq(qrRegistry.qrToken, qrToken));
    await db
      .update(admitReadModel)
      .set({ qrStatus: 'INVALIDATED', cardStatus: 'INVALIDATED', updatedAt: new Date() })
      .where(eq(admitReadModel.rollNumber, rollNumber));
    await cache.del(`qr:${qrToken}`);
    await cache.del(`admit:${rollNumber}`);
  }

  if (event.eventType === 'ResultPublished') {
    const revision = Number(p.revision);
    await db
      .insert(scoringHistoryLog)
      .values({
        eventId: event.eventId,
        correlationId: event.correlationId,
        applicationId: Number(p.applicationId),
        rollNumber: String(p.rollNumber),
        shiftCode: String(p.shiftCode),
        dob: String(p.dob),
        rawMarks: Number(p.rawMarks),
        normalisedMarks: Number(p.normalisedMarks),
        wrongCount: Number(p.wrongCount),
        provisionalMarks: p.provisionalMarks !== undefined ? Number(p.provisionalMarks) : null,
        breakdown: p.breakdown as Record<string, unknown>,
        sheetObjectKey: String(p.sheetObjectKey),
        answerKeyVersion: Number(p.answerKeyVersion),
        normalisationVersion: Number(p.normalisationVersion),
        revision,
        reason: String(p.reason),
      })
      .onConflictDoNothing();

    await rebuildRevisionFromHistory(revision, String(p.reason), event.correlationId, true);
  }

  await db
    .insert(processedEvents)
    .values({ consumerName: 'results-projection', eventId: event.eventId })
    .onConflictDoNothing();
}

/**
 * Scenario 18: Rebuilds the merit list & read model for a revision (or all revisions)
 * strictly from `results.scoring_history_log` and updates Redis read cache!
 */
export async function rebuildRevisionFromHistory(
  revision: number,
  reason: string,
  correlationId: string,
  emitNotifications = false
) {
  const db = await getDb();
  const historyRows = await db
    .select()
    .from(scoringHistoryLog)
    .where(eq(scoringHistoryLog.revision, revision));

  if (historyRows.length === 0) return { rebuilt: 0 };

  const deptRows = await db.select().from(departments).orderBy(asc(departments.id));
  const ranked = rankAndAssignDepartments(historyRows, deptRows);

  // Previous revision for detecting selection changes (Scenario 14)
  const prevRows =
    revision > 1
      ? await db.select().from(resultReadModel).where(eq(resultReadModel.revision, revision - 1))
      : [];
  const prevMap = new Map(prevRows.map((r) => [r.applicationId, r]));

  const changedDepts = new Set<string>();

  await db.transaction(async (tx) => {
    for (const r of ranked) {
      await tx
        .insert(resultReadModel)
        .values({
          revision,
          applicationId: r.applicationId,
          rollNumber: r.rollNumber,
          shiftCode: r.shiftCode,
          dob: r.dob,
          rawMarks: r.rawMarks,
          normalisedMarks: r.normalisedMarks,
          wrongCount: r.wrongCount,
          meritRank: r.meritRank,
          selectionStatus: r.selectionStatus,
          selectedDepartmentCode: r.selectedDepartmentCode,
          selectedPost: r.selectedPost,
          provisionalMarks: r.provisionalMarks,
          breakdown: r.breakdown,
          sheetObjectKey: r.sheetObjectKey,
          answerKeyVersion: r.answerKeyVersion,
          normalisationVersion: r.normalisationVersion,
          revisionReason: reason,
        })
        .onConflictDoUpdate({
          target: [resultReadModel.revision, resultReadModel.applicationId],
          set: {
            rawMarks: r.rawMarks,
            normalisedMarks: r.normalisedMarks,
            meritRank: r.meritRank,
            selectionStatus: r.selectionStatus,
            selectedDepartmentCode: r.selectedDepartmentCode,
            selectedPost: r.selectedPost,
            revisionReason: reason,
            updatedAt: new Date(),
          },
        });

      const prev = prevMap.get(r.applicationId);
      if (
        prev &&
        (prev.selectedDepartmentCode !== r.selectedDepartmentCode || prev.meritRank !== r.meritRank)
      ) {
        if (prev.selectedDepartmentCode) changedDepts.add(prev.selectedDepartmentCode);
        if (r.selectedDepartmentCode) changedDepts.add(r.selectedDepartmentCode);
      } else if (r.selectedDepartmentCode) {
        changedDepts.add(r.selectedDepartmentCode);
      }
    }

    await tx
      .insert(meritSnapshots)
      .values({ revision, reason, totalCandidates: ranked.length })
      .onConflictDoUpdate({
        target: meritSnapshots.revision,
        set: { reason, totalCandidates: ranked.length, publishedAt: new Date() },
      });

    await tx
      .update(systemClock)
      .set({ activeRevision: revision, updatedAt: new Date() })
      .where(eq(systemClock.id, 1));
  });

  // Warm Redis cache for peak result-day reads
  for (const r of ranked) {
    await cache.set(`result:v${revision}:${r.rollNumber}`, JSON.stringify(r), 600);
  }

  if (emitNotifications) {
    for (const r of ranked) {
      await publishEvent({
        eventId: `notif-res-${revision}-${r.rollNumber}`,
        eventType: 'NotificationRequested',
        schemaVersion: 2,
        correlationId,
        occurredAt: new Date().toISOString(),
        payload: {
          recipientId: r.rollNumber,
          recipientType: 'CANDIDATE',
          eventRevision: revision,
          templateType: 'RESULT_PUBLISHED',
          rollNumber: r.rollNumber,
          normalisedMarks: r.normalisedMarks,
          meritRank: r.meritRank,
          selectionStatus: r.selectionStatus,
          reason,
        },
      });
    }

    for (const deptCode of changedDepts) {
      const selectedForDept = ranked.filter((x) => x.selectedDepartmentCode === deptCode);
      await publishEvent({
        eventId: `notif-dept-${revision}-${deptCode}`,
        eventType: 'DepartmentSelectionChanged',
        schemaVersion: 2,
        correlationId,
        occurredAt: new Date().toISOString(),
        payload: {
          recipientId: deptCode,
          recipientType: 'DEPARTMENT',
          eventRevision: revision,
          templateType: 'SELECTION_CHANGED',
          departmentCode: deptCode,
          selectedCount: selectedForDept.length,
          candidates: selectedForDept.map((c) => ({
            rollNumber: c.rollNumber,
            meritRank: c.meritRank,
            normalisedMarks: c.normalisedMarks,
          })),
          reason,
        },
      });
    }
  }

  return { rebuilt: ranked.length, revision };
}

/**
 * Scenario 18: Deletes the merit list & result_read_model and rebuilds everything from scoring_history_log.
 */
export async function wipeAndRebuildMeritList(correlationId: string) {
  const db = await getDb();
  const snapshots = await db
    .select()
    .from(meritSnapshots)
    .orderBy(asc(meritSnapshots.revision));

  await db.delete(resultReadModel);
  await db.delete(meritSnapshots);

  let totalRebuilt = 0;
  for (const snap of snapshots) {
    const res = await rebuildRevisionFromHistory(snap.revision, snap.reason, correlationId, false);
    totalRebuilt += res.rebuilt;
  }
  return { totalRebuilt, revisionsRestored: snapshots.length };
}

/**
 * Peak Result Lookup (20 lakh lookups/hr):
 * Reads Redis first -> falls back to results.result_read_model. ZERO dependency on exam-ops!
 */
export async function lookupCandidateResult(rollNumber: string) {
  const clock = await getClockState();
  if (!clock.isResultsLive) {
    return {
      published: false,
      message: 'Results are not yet live. Please wait until the announced publication minute.',
      publishAt: clock.resultsPublishAt.toISOString(),
      currentSystemTime: clock.now.toISOString(),
    };
  }

  const rev = clock.activeRevision;
  const cacheKey = `result:v${rev}:${rollNumber}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    return { published: true, source: 'redis-cache', revision: rev, result: JSON.parse(cached) };
  }

  const db = await getDb();
  const rows = await db
    .select()
    .from(resultReadModel)
    .where(and(eq(resultReadModel.revision, rev), eq(resultReadModel.rollNumber, rollNumber)));

  if (rows.length === 0) {
    return { published: true, found: false, revision: rev };
  }

  // Also fetch revision history for transparency (Invariant 7)
  const history = await db
    .select({
      revision: resultReadModel.revision,
      rawMarks: resultReadModel.rawMarks,
      normalisedMarks: resultReadModel.normalisedMarks,
      meritRank: resultReadModel.meritRank,
      reason: resultReadModel.revisionReason,
      updatedAt: resultReadModel.updatedAt,
    })
    .from(resultReadModel)
    .where(eq(resultReadModel.rollNumber, rollNumber))
    .orderBy(desc(resultReadModel.revision));

  const payload = { ...rows[0], revisionHistory: history };
  await cache.set(cacheKey, JSON.stringify(payload), 600);
  return { published: true, source: 'read-model-db', revision: rev, result: payload };
}

export async function verifyQrCode(qrToken: string) {
  const cacheKey = `qr:${qrToken}`;
  const cached = await cache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const db = await getDb();
  const rows = await db.select().from(qrRegistry).where(eq(qrRegistry.qrToken, qrToken));
  if (rows.length === 0) {
    return { valid: false, status: 'UNKNOWN', reason: 'QR token not recognized' };
  }
  const r = rows[0];
  // Strictly non-PII verification summary (Invariant 10!)
  const out = {
    valid: r.status === 'VALID',
    status: r.status,
    rollNumber: r.rollNumber,
    centreName: r.centreName,
    shiftCode: r.shiftCode,
    reason: r.reason || (r.status === 'VALID' ? 'Verified official admit card' : 'Invalidated'),
  };
  await cache.set(cacheKey, JSON.stringify(out), 120);
  return out;
}

export async function getAdmitCardStatus(rollNumber: string) {
  const db = await getDb();
  const rows = await db
    .select()
    .from(admitReadModel)
    .where(eq(admitReadModel.rollNumber, rollNumber));
  if (rows.length === 0) return { status: 'NOT_ALLOCATED' };
  return rows[0];
}

export async function getAdmitCardPdfBuffer(rollNumber: string): Promise<Buffer> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(admitReadModel)
    .where(eq(admitReadModel.rollNumber, rollNumber));
  if (rows.length === 0 || !rows[0].pdfObjectKey) {
    throw Object.assign(new Error('Admit card PDF not ready yet'), { statusCode: 404 });
  }
  return getObject(rows[0].pdfObjectKey);
}
