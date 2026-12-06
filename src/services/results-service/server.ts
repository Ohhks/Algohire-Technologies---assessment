import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { z } from 'zod';
import { desc, eq, and } from 'drizzle-orm';
import { config } from '../../shared/config.js';
import { getDb } from '../../shared/db.js';
import { resultReadModel, meritSnapshots } from '../../db/schema.js';
import { securityMiddleware, requireAuth, assertCandidateOwnership } from '../../shared/security.js';
import { getClockState, setSystemClock } from '../../shared/clock.js';
import {
  lookupCandidateResult,
  verifyQrCode,
  getAdmitCardStatus,
  getAdmitCardPdfBuffer,
  wipeAndRebuildMeritList,
  handleResultsProjectionEvent,
} from './logic.js';
import { consumeQueue, QUEUES } from '../../shared/broker.js';
import { runMigrations } from '../../db/migrate.js';
import { seedDatabase } from '../../db/seed.js';

export function createResultsApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
  app.use(cookieParser());
  app.use(express.json());
  app.use(securityMiddleware());

  app.get('/health', async (_req, res) => {
    const clock = await getClockState();
    res.json({ service: 'results-service', status: 'ok', clock });
  });

  // Public QR verification (Zero PII: returns validity, rollNumber, centre, shift)
  app.get('/api/qr/verify/:qrToken', async (req, res, next) => {
    try {
      res.json(await verifyQrCode(String(req.params.qrToken)));
    } catch (err) {
      next(err);
    }
  });

  // Admit card status & PDF download (protected by candidate ownership - Invariant 10)
  app.get('/api/admit-status/:rollNumber', requireAuth(), async (req, res, next) => {
    try {
      const status = await getAdmitCardStatus(String(req.params.rollNumber));
      if ('applicationId' in status && status.applicationId) {
        assertCandidateOwnership(req.user!, status.applicationId);
      }
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/admit-card/:rollNumber/pdf', requireAuth(), async (req, res, next) => {
    try {
      const status = await getAdmitCardStatus(String(req.params.rollNumber));
      if ('applicationId' in status && status.applicationId) {
        assertCandidateOwnership(req.user!, status.applicationId);
      }
      const pdf = await getAdmitCardPdfBuffer(String(req.params.rollNumber));
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="admit-${String(req.params.rollNumber)}.pdf"`);
      res.send(pdf);
    } catch (err) {
      next(err);
    }
  });

  // Peak-safe Result Lookup (reads Redis + read-model DB; enforces PII ownership for candidates)
  app.get('/api/results/:rollNumber', requireAuth(), async (req, res, next) => {
    try {
      if (req.user!.role === 'CANDIDATE' && req.user!.rollNumber !== String(req.params.rollNumber)) {
        res.status(403).json({ error: 'Forbidden: cannot view another candidate result' });
        return;
      }
      res.json(await lookupCandidateResult(String(req.params.rollNumber)));
    } catch (err) {
      next(err);
    }
  });

  // Public anonymized merit board (no personal PII: roll number, marks, rank, selection)
  app.get('/api/merit', async (_req, res, next) => {
    try {
      const clock = await getClockState();
      if (!clock.isResultsLive) {
        res.json({ published: false, publishAt: clock.resultsPublishAt.toISOString(), rows: [], snapshots: [] });
        return;
      }
      const db = await getDb();
      const [rows, snapshots] = await Promise.all([
        db
          .select({
            rollNumber: resultReadModel.rollNumber,
            shiftCode: resultReadModel.shiftCode,
            rawMarks: resultReadModel.rawMarks,
            normalisedMarks: resultReadModel.normalisedMarks,
            wrongCount: resultReadModel.wrongCount,
            meritRank: resultReadModel.meritRank,
            selectionStatus: resultReadModel.selectionStatus,
            selectedDepartmentCode: resultReadModel.selectedDepartmentCode,
            selectedPost: resultReadModel.selectedPost,
            revision: resultReadModel.revision,
          })
          .from(resultReadModel)
          .where(eq(resultReadModel.revision, clock.activeRevision))
          .orderBy(resultReadModel.meritRank)
          .limit(200),
        db.select().from(meritSnapshots).orderBy(desc(meritSnapshots.revision)),
      ]);
      res.json({ published: true, activeRevision: clock.activeRevision, rows, snapshots });
    } catch (err) {
      next(err);
    }
  });

  // Department selected candidates list
  app.get('/api/departments/:code/selections', requireAuth(['DEPARTMENT', 'CONTROLLER']), async (req, res, next) => {
    try {
      const clock = await getClockState();
      if (!clock.isResultsLive) {
        res.json({ published: false, candidates: [] });
        return;
      }
      const db = await getDb();
      const deptCode = String(req.params.code);
      const rows = await db
        .select({
          rollNumber: resultReadModel.rollNumber,
          meritRank: resultReadModel.meritRank,
          normalisedMarks: resultReadModel.normalisedMarks,
          selectedDepartmentCode: resultReadModel.selectedDepartmentCode,
          selectedPost: resultReadModel.selectedPost,
          revision: resultReadModel.revision,
          revisionReason: resultReadModel.revisionReason,
        })
        .from(resultReadModel)
        .where(
          and(
            eq(resultReadModel.revision, clock.activeRevision),
            eq(resultReadModel.selectedDepartmentCode, deptCode)
          )
        )
        .orderBy(resultReadModel.meritRank);

      res.json({ published: true, revision: clock.activeRevision, departmentCode: deptCode, candidates: rows });
    } catch (err) {
      next(err);
    }
  });

  // Controllable System Clock endpoint (for testing publication minute without waiting!)
  app.get('/api/admin/clock', async (_req, res, next) => {
    try {
      res.json(await getClockState());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/clock', requireAuth(['CONTROLLER']), async (req, res, next) => {
    try {
      const body = z
        .object({
          overrideNowIso: z.string().nullable().optional(),
          resultsPublishAtIso: z.string().optional(),
        })
        .parse(req.body);
      await setSystemClock(body);
      res.json(await getClockState());
    } catch (err) {
      next(err);
    }
  });

  // Scenario 18: Wipe & rebuild merit list from scoring_history_log
  app.post('/api/admin/merit/rebuild', requireAuth(['CONTROLLER']), async (req, res, next) => {
    try {
      const out = await wipeAndRebuildMeritList(req.correlationId!);
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  app.use((err: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode || 400).json({ error: err.message });
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('results-service\\server.ts') || process.argv[1]?.endsWith('results-service/server.ts')) {
  (async () => {
    await runMigrations();
    await seedDatabase();
    await consumeQueue(QUEUES.RESULTS_PROJECTION, handleResultsProjectionEvent, 10);
    const app = createResultsApp();
    app.listen(config.ports.results, () => {
      console.log(`[results-service] listening on port ${config.ports.results} (with projection consumer)`);
    });
  })();
}
