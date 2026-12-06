/**
 * Convenience local runner that boots all 4 microservices, 4 background workers,
 * and the fault-injectable simulator suite for local verification without Docker.
 */
process.env.USE_EMBEDDED_INFRA = process.env.USE_EMBEDDED_INFRA || '1';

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

async function main() {
  await runMigrations();
  await seedDatabase();

  // Register embedded queue consumers
  await consumeQueue(QUEUES.ADMIT_CARDS, handleAdmitCardEvent);
  await consumeQueue(QUEUES.SCORING, handleScoringEvent);
  await consumeQueue(QUEUES.RESULTS_PROJECTION, handleResultsProjectionEvent);
  await consumeQueue(QUEUES.NOTIFICATIONS, async (evt) => processNotificationEvent(evt));

  createGatewayApp().listen(config.ports.gateway, () =>
    console.log(`[gateway-portal] http://localhost:${config.ports.gateway}`)
  );
  createExamOpsApp().listen(config.ports.examOps, () =>
    console.log(`[exam-ops] http://localhost:${config.ports.examOps}`)
  );
  createResultsApp().listen(config.ports.results, () =>
    console.log(`[results-service] http://localhost:${config.ports.results}`)
  );
  createNotificationApp().listen(config.ports.notifications, () =>
    console.log(`[notification-service] http://localhost:${config.ports.notifications}`)
  );
  createSimulatorApp().listen(config.ports.simulators, () =>
    console.log(`[simulators] http://localhost:${config.ports.simulators}`)
  );

  setInterval(() => {
    flushOutbox().catch((e) => console.error('[outbox-relay]', e));
  }, 250);

  console.log('\nParikshaHub local stack is running!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
