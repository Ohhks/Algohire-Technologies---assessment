import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { config } from '../../shared/config.js';
import { getDb } from '../../shared/db.js';
import { applications, payments, users, objections } from '../../db/schema.js';
import {
  securityMiddleware,
  requireAuth,
  assertCandidateOwnership,
  getPublicKeyPem,
  type UserRole,
} from '../../shared/security.js';
import {
  loginWithPassword,
  demoLoginByRole,
  registerPasskey,
  loginWithPasskey,
  registerCandidate,
  updateCandidatePhoto,
  getCandidatePhoto,
  initiateExamFee,
  handlePaymentCallback,
  fileObjection,
  resolveObjections,
  listAllFinanceStats,
} from './logic.js';
import { runMigrations } from '../../db/migrate.js';
import { seedDatabase } from '../../db/seed.js';

export function createGatewayApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
  app.use(cookieParser());
  app.use(express.json({ limit: '5mb' }));
  app.use(securityMiddleware());

  app.get('/health', (_req, res) => {
    res.json({
      service: 'gateway-portal',
      status: 'ok',
      securityProfile: 'Google-2027-Passkey+PQC-Ready',
      ed25519PublicKeyPem: getPublicKeyPem(),
    });
  });

  // --- AUTH & GOOGLE 2027 PASSKEYS ---
  app.post('/api/auth/login', async (req, res, next) => {
    try {
      const body = z.object({ email: z.string().email(), password: z.string().min(4) }).parse(req.body);
      const data = await loginWithPassword(body.email, body.password);
      res.cookie('pariksha_token', data.token, { httpOnly: true, sameSite: 'strict' });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/demo-login', async (req, res, next) => {
    try {
      const body = z
        .object({
          role: z.enum(['CANDIDATE', 'CONTROLLER', 'FINANCE', 'SCANNER', 'EXPERT', 'HELPDESK', 'DEPARTMENT']),
          email: z.string().email().optional(),
        })
        .parse(req.body);
      const data = await demoLoginByRole(body.role as UserRole, body.email);
      res.cookie('pariksha_token', data.token, { httpOnly: true, sameSite: 'strict' });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/passkey/register', requireAuth(), async (req, res, next) => {
    try {
      const body = z.object({ credentialId: z.string().min(6), publicKeyPem: z.string().min(10) }).parse(req.body);
      const out = await registerPasskey(req.user!.userId, body.credentialId, body.publicKeyPem);
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/passkey/login', async (req, res, next) => {
    try {
      const body = z.object({ email: z.string().email(), credentialId: z.string().min(6) }).parse(req.body);
      const data = await loginWithPasskey(body.email, body.credentialId);
      res.cookie('pariksha_token', data.token, { httpOnly: true, sameSite: 'strict' });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/auth/me', requireAuth(), (req, res) => {
    res.json({ user: req.user });
  });

  // --- CANDIDATE APPLICATION & PII-ISOLATED PHOTO ---
  app.post('/api/applications', async (req, res, next) => {
    try {
      const body = z
        .object({
          email: z.string().email(),
          fullName: z.string().min(2),
          dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          phone: z.string().min(8),
          districtPref1: z.string(),
          districtPref2: z.string(),
          districtPref3: z.string(),
          feeWaiver: z.boolean().optional(),
          needsGroundFloor: z.boolean().optional(),
          needsScribe: z.boolean().optional(),
        })
        .parse(req.body);
      const created = await registerCandidate(body);
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/applications/me', requireAuth(['CANDIDATE']), async (req, res, next) => {
    try {
      const db = await getDb();
      const rows = await db
        .select()
        .from(applications)
        .where(eq(applications.userId, req.user!.userId));
      if (rows.length === 0) {
        res.status(404).json({ error: 'Application not found' });
        return;
      }
      const payRows = await db.select().from(payments).where(eq(payments.applicationId, rows[0].id));
      const objRows = await db.select().from(objections).where(eq(objections.applicationId, rows[0].id));
      res.json({ application: rows[0], payments: payRows, objections: objRows });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/applications/:id', requireAuth(), async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      assertCandidateOwnership(req.user!, id);
      const db = await getDb();
      const rows = await db.select().from(applications).where(eq(applications.id, id));
      if (rows.length === 0) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const uRows = await db.select().from(users).where(eq(users.id, rows[0].userId));
      res.json({
        application: rows[0],
        candidateName: uRows[0]?.fullName,
        dob: uRows[0]?.dob,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/applications/:id/photo', requireAuth(), async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      assertCandidateOwnership(req.user!, id, ['CONTROLLER']);
      const label = typeof req.body?.label === 'string' ? req.body.label : `Updated Photo ${Date.now()}`;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="200"><rect width="160" height="200" fill="#dfd5c8"/><circle cx="80" cy="68" r="34" fill="#b84a39"/><rect x="34" y="112" width="92" height="66" rx="22" fill="#2b2623"/><text x="80" y="192" font-size="10" text-anchor="middle" fill="#1f1b18">${label.slice(0, 22)}</text></svg>`;
      const updated = await updateCandidatePhoto(id, Buffer.from(svg), req.correlationId!);
      res.json({ application: updated, message: 'Photo updated and high-priority admit card regeneration queued.' });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/applications/:id/photo', requireAuth(), async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      assertCandidateOwnership(req.user!, id);
      const buf = await getCandidatePhoto(id);
      res.setHeader('Content-Type', 'image/svg+xml');
      res.send(buf);
    } catch (err) {
      next(err);
    }
  });

  // --- PAYMENTS & OBJECTIONS ---
  app.post('/api/payments/exam-fee', requireAuth(['CANDIDATE', 'CONTROLLER']), async (req, res, next) => {
    try {
      const appId = Number(req.body?.applicationId ?? req.user!.applicationId);
      assertCandidateOwnership(req.user!, appId, ['CONTROLLER', 'FINANCE']);
      const payment = await initiateExamFee(appId);
      res.json({ payment });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/payments/callback', async (req, res, next) => {
    try {
      const body = z
        .object({
          idempotencyKey: z.string(),
          gatewayTxnId: z.string(),
          callbackStatus: z.enum(['SUCCESS', 'FAILED']),
          queryStatusOverride: z.enum(['SUCCESS', 'FAILED', 'PENDING']).optional(),
        })
        .parse(req.body);
      const result = await handlePaymentCallback({
        ...body,
        correlationId: req.correlationId!,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/objections', requireAuth(['CANDIDATE', 'CONTROLLER']), async (req, res, next) => {
    try {
      const body = z
        .object({
          applicationId: z.number().optional(),
          shiftCode: z.string(),
          questionNo: z.number().int().min(1).max(150),
          proposedAnswer: z.string().min(1),
          rationale: z.string().min(3),
        })
        .parse(req.body);
      const appId = body.applicationId ?? req.user!.applicationId!;
      assertCandidateOwnership(req.user!, appId, ['CONTROLLER']);
      const out = await fileObjection({
        applicationId: appId,
        shiftCode: body.shiftCode,
        questionNo: body.questionNo,
        proposedAnswer: body.proposedAnswer,
        rationale: body.rationale,
        correlationId: req.correlationId!,
      });
      res.status(201).json(out);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/objections/resolve', requireAuth(['EXPERT', 'FINANCE', 'CONTROLLER']), async (req, res, next) => {
    try {
      const body = z
        .object({
          decisions: z.array(z.object({ objectionId: z.number(), upheld: z.boolean() })),
        })
        .parse(req.body);
      const summary = await resolveObjections(body.decisions, req.correlationId!);
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/finance/summary', requireAuth(['FINANCE', 'CONTROLLER']), async (_req, res, next) => {
    try {
      res.json(await listAllFinanceStats());
    } catch (err) {
      next(err);
    }
  });

  // Helpdesk lookup (returns safe diagnostic info for candidate)
  app.get('/api/helpdesk/candidate/:rollNumber', requireAuth(['HELPDESK', 'CONTROLLER']), async (req, res, next) => {
    try {
      const db = await getDb();
      const apps = await db
        .select()
        .from(applications)
        .where(eq(applications.rollNumber, String(req.params.rollNumber)));
      if (apps.length === 0) {
        res.status(404).json({ error: 'Roll number not found' });
        return;
      }
      const payRows = await db.select().from(payments).where(eq(payments.applicationId, apps[0].id));
      res.json({ application: apps[0], payments: payRows });
    } catch (err) {
      next(err);
    }
  });

  // Error handler
  app.use((err: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const code = err.statusCode || 400;
    res.status(code).json({ error: err.message });
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('gateway-portal\\server.ts') || process.argv[1]?.endsWith('gateway-portal/server.ts')) {
  (async () => {
    await runMigrations();
    await seedDatabase();
    const app = createGatewayApp();
    app.listen(config.ports.gateway, () => {
      console.log(`[gateway-portal] listening on port ${config.ports.gateway}`);
    });
  })();
}
