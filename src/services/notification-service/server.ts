import express from 'express';
import cors from 'cors';
import { config } from '../../shared/config.js';
import { securityMiddleware } from '../../shared/security.js';
import { getNotificationStats } from './logic.js';
import { runMigrations } from '../../db/migrate.js';
import { seedDatabase } from '../../db/seed.js';
import { getDb } from '../../shared/db.js';
import { departments, notificationDeliveries } from '../../db/schema.js';
import { eq } from 'drizzle-orm';

export function createNotificationApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json());
  app.use(securityMiddleware());

  app.get('/health', (_req, res) => {
    res.json({ service: 'notification-service', status: 'ok' });
  });

  app.get('/api/notifications/stats', async (_req, res, next) => {
    try {
      res.json(await getNotificationStats());
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/notifications/candidate/:rollNumber', async (req, res, next) => {
    try {
      const db = await getDb();
      const rows = await db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.recipientId, req.params.rollNumber));
      res.json({ deliveries: rows });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/notifications/departments', async (_req, res, next) => {
    try {
      const db = await getDb();
      res.json({ departments: await db.select().from(departments) });
    } catch (err) {
      next(err);
    }
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('notification-service\\server.ts') || process.argv[1]?.endsWith('notification-service/server.ts')) {
  (async () => {
    await runMigrations();
    await seedDatabase();
    const app = createNotificationApp();
    app.listen(config.ports.notifications, () => {
      console.log(`[notification-service] listening on port ${config.ports.notifications}`);
    });
  })();
}
