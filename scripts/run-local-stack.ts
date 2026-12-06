/**
 * All-in-One Local Stack Runner (Zero Docker required):
 * Boots all 4 microservices (:4001-:4004), 4 background workers,
 * the fault-injectable simulator suite (:4005), AND serves the built
 * React frontend + reverse proxy on http://localhost:3000!
 */
process.env.USE_EMBEDDED_INFRA = process.env.USE_EMBEDDED_INFRA || '1';

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { config } from '../src/shared/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedDatabase } from '../src/db/seed.js';
import { createGatewayApp } from '../src/services/gateway-portal/server.js';
import { createExamOpsApp } from '../src/services/exam-ops/server.js';
import { createResultsApp } from '../src/services/results-service/server.js';
import { createNotificationApp } from '../src/services/notification-service/server.js';
import { createSimulatorApp } from '../src/simulators/server.js';
import { consumeQueue, QUEUES } from '../src/shared/broker.js';
import { handleAdmitCardEvent } from '../src/workers/admit-worker.js';
import { handleScoringEvent } from '../src/workers/scoring-worker.js';
import { handleResultsProjectionEvent } from '../src/services/results-service/logic.js';
import { processNotificationEvent } from '../src/services/notification-service/logic.js';
import { flushOutbox } from '../src/shared/outbox.js';

function resolveUpstreamPort(url: string): number {
  if (url.startsWith('/api/ops')) return config.ports.examOps;
  if (
    url.startsWith('/api/qr') ||
    url.startsWith('/api/admit-status') ||
    url.startsWith('/api/admit-card') ||
    url.startsWith('/api/results') ||
    url.startsWith('/api/merit') ||
    url.startsWith('/api/departments') ||
    url.startsWith('/api/admin')
  ) {
    return config.ports.results;
  }
  if (url.startsWith('/api/notifications')) return config.ports.notifications;
  if (url.startsWith('/sim')) return config.ports.simulators;
  return config.ports.gateway;
}

function createFrontendGatewayServer() {
  const app = express();
  const distDir = path.resolve(process.cwd(), 'frontend', 'dist');

  app.use((req, res, next) => {
    if (!req.url.startsWith('/api') && !req.url.startsWith('/sim')) {
      next();
      return;
    }
    const targetPort = resolveUpstreamPort(req.url);
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.originalUrl,
        method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      res.status(502).json({ error: `Upstream service error: ${err.message}` });
    });
    req.pipe(proxyReq);
  });

  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.send('Frontend not built yet. Run: npm --prefix frontend run build');
    });
  }

  return app;
}

async function main() {
  await runMigrations();
  await seedDatabase();

  // Register embedded queue consumers
  await consumeQueue(QUEUES.ADMIT_CARDS, handleAdmitCardEvent);
  await consumeQueue(QUEUES.SCORING, handleScoringEvent);
  await consumeQueue(QUEUES.RESULTS_PROJECTION, handleResultsProjectionEvent);
  await consumeQueue(QUEUES.NOTIFICATIONS, async (evt) => processNotificationEvent(evt));

  createGatewayApp().listen(config.ports.gateway, () =>
    console.log(`[gateway-portal]      http://localhost:${config.ports.gateway}`)
  );
  createExamOpsApp().listen(config.ports.examOps, () =>
    console.log(`[exam-ops]            http://localhost:${config.ports.examOps}`)
  );
  createResultsApp().listen(config.ports.results, () =>
    console.log(`[results-service]     http://localhost:${config.ports.results}`)
  );
  createNotificationApp().listen(config.ports.notifications, () =>
    console.log(`[notification-service]http://localhost:${config.ports.notifications}`)
  );
  createSimulatorApp().listen(config.ports.simulators, () =>
    console.log(`[simulators]          http://localhost:${config.ports.simulators}`)
  );
  createFrontendGatewayServer().listen(3000, () =>
    console.log(`[ParikshaHub Portal]  http://localhost:3000  <-- OPEN THIS IN YOUR BROWSER`)
  );

  setInterval(() => {
    flushOutbox().catch((e) => console.error('[outbox-relay]', e));
  }, 250);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
