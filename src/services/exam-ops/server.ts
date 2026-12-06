import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { config } from '../../shared/config.js';
import { getDb } from '../../shared/db.js';
import {
  centres,
  centreShifts,
  allocations,
  answerSheets,
  answerKeys,
  scores,
  districts,
  normalisationConfigs,
} from '../../db/schema.js';
import { securityMiddleware, requireAuth } from '../../shared/security.js';
import {
  runAllocation,
  cancelCentreAndReallocate,
  ingestScanBatchChunk,
  recordAttendance,
  resolveManualReviewSheet,
  publishFinalKey,
  publishExamResults,
} from './logic.js';
import { runMigrations } from '../../db/migrate.js';
import { seedDatabase } from '../../db/seed.js';

export function createExamOpsApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
  app.use(cookieParser());
  app.use(express.json({ limit: '10mb' }));
  app.use(securityMiddleware());

  app.get('/health', (_req, res) => {
    res.json({ service: 'exam-ops', status: 'ok' });
  });

  // Public overview of districts, centres & capacity stats (no PII!)
  app.get('/api/ops/overview', async (_req, res, next) => {
    try {
      const db = await getDb();
      const [distRows, ctrRows, csRows, allocRows, sheetRows, normRows] = await Promise.all([
        db.select().from(districts),
        db.select().from(centres),
        db.select().from(centreShifts),
        db.select().from(allocations),
        db.select().from(answerSheets),
        db.select().from(normalisationConfigs),
      ]);

      res.json({
        districtsCount: distRows.length,
        centresCount: ctrRows.length,
        activeCentresCount: ctrRows.filter((c) => c.status === 'ACTIVE').length,
        cancelledCentresCount: ctrRows.filter((c) => c.status === 'CANCELLED').length,
        totalSeatCapacity: csRows.reduce((a, b) => a + b.totalCapacity, 0),
        totalAllocatedSeats: csRows.reduce((a, b) => a + b.allocatedTotal, 0),
        allocationsCount: allocRows.length,
        sheetsSummary: {
          total: sheetRows.length,
          uploaded: sheetRows.filter((s) => s.status === 'UPLOADED').length,
          scoredProvisional: sheetRows.filter((s) => s.status === 'SCORED_PROVISIONAL').length,
          scoredFinal: sheetRows.filter((s) => s.status === 'SCORED_FINAL').length,
          manualReview: sheetRows.filter((s) => s.status === 'MANUAL_REVIEW').length,
          corruptQuarantined: sheetRows.filter((s) => s.status === 'CORRUPT_QUARANTINED').length,
          absentFlagged: sheetRows.filter((s) => s.status === 'ABSENT_FLAGGED').length,
        },
        centresSample: ctrRows.slice(0, 15),
        normalisationConfigs: normRows,
      });
    } catch (err) {
      next(err);
    }
  });

  // Run deterministic seat allocation
  app.post('/api/ops/allocate', requireAuth(['CONTROLLER']), async (req, res, next) => {
    try {
      const result = await runAllocation(req.correlationId!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Scenario 3: Cancel a centre and re-allocate only displaced candidates
  app.post('/api/ops/centres/:code/cancel', requireAuth(['CONTROLLER']), async (req, res, next) => {
    try {
      const result = await cancelCentreAndReallocate(String(req.params.code), req.correlationId!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Scenario 7, 8, 16: Resumable chunked scan upload
  app.post('/api/ops/scans/chunk', requireAuth(['SCANNER', 'CONTROLLER']), async (req, res, next) => {
    try {
      const body = z
        .object({
          hubCode: z.string(),
          batchId: z.string(),
          chunkIndex: z.number().int().min(0),
          totalChunks: z.number().int().min(1),
          sheets: z.array(
            z.object({
              rollNumber: z.string(),
              shiftCode: z.string(),
              responses: z.record(z.string()),
              corrupt: z.boolean().optional(),
              unreadable: z.boolean().optional(),
              reviewReason: z.string().optional(),
            })
          ),
        })
        .parse(req.body);
      const out = await ingestScanBatchChunk({ ...body, correlationId: req.correlationId! });
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // Scenario 8: List & resolve human-review sheets
  app.get('/api/ops/scans/manual-review', requireAuth(['SCANNER', 'CONTROLLER']), async (_req, res, next) => {
    try {
      const db = await getDb();
      const rows = await db
        .select()
        .from(answerSheets)
        .where(eq(answerSheets.status, 'MANUAL_REVIEW'));
      res.json({ queue: rows });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ops/scans/manual-review/:rollNumber/resolve', requireAuth(['SCANNER', 'CONTROLLER']), async (req, res, next) => {
    try {
      const body = z.object({ responses: z.record(z.string()) }).parse(req.body);
      const out = await resolveManualReviewSheet(String(req.params.rollNumber), body.responses, req.correlationId!);
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // Scenario 15: Late/out-of-order offline attendance
  app.post('/api/ops/attendance', requireAuth(['CONTROLLER', 'SCANNER']), async (req, res, next) => {
    try {
      const body = z
        .object({
          centreId: z.number().int(),
          shiftCode: z.string(),
          entries: z.array(z.object({ rollNumber: z.string(), status: z.enum(['PRESENT', 'ABSENT']) })),
        })
        .parse(req.body);
      const out = await recordAttendance({ ...body, correlationId: req.correlationId! });
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // Answer keys
  app.get('/api/ops/keys', async (_req, res, next) => {
    try {
      const db = await getDb();
      res.json({ keys: await db.select().from(answerKeys) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ops/keys/revise', requireAuth(['EXPERT', 'CONTROLLER']), async (req, res, next) => {
    try {
      const body = z
        .object({
          shiftCode: z.string(),
          answers: z.record(z.array(z.string())),
          droppedQuestions: z.array(z.number().int()).default([]),
          changedQuestions: z.array(z.number().int()).default([]),
        })
        .parse(req.body);
      const out = await publishFinalKey({ ...body, correlationId: req.correlationId! });
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // Publish final results (or revised normalisation revision - Scenario 14)
  app.post('/api/ops/results/publish', requireAuth(['CONTROLLER']), async (req, res, next) => {
    try {
      const body = z
        .object({
          reason: z.string().min(3),
          shiftStatsOverride: z.record(z.object({ mean: z.number(), sd: z.number() })).optional(),
        })
        .parse(req.body);
      const out = await publishExamResults({ ...body, correlationId: req.correlationId! });
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/ops/scores', requireAuth(['CONTROLLER', 'EXPERT']), async (_req, res, next) => {
    try {
      const db = await getDb();
      res.json({ scores: await db.select().from(scores) });
    } catch (err) {
      next(err);
    }
  });

  app.use((err: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode || 400).json({ error: err.message });
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('exam-ops\\server.ts') || process.argv[1]?.endsWith('exam-ops/server.ts')) {
  (async () => {
    await runMigrations();
    await seedDatabase();
    const app = createExamOpsApp();
    app.listen(config.ports.examOps, () => {
      console.log(`[exam-ops] listening on port ${config.ports.examOps}`);
    });
  })();
}
