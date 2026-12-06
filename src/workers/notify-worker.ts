import { fileURLToPath } from 'node:url';
import { consumeQueue, QUEUES } from '../shared/broker.js';
import { processNotificationEvent } from '../services/notification-service/logic.js';
import { runMigrations } from '../db/migrate.js';

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  (async () => {
    await runMigrations();
    await consumeQueue(
      QUEUES.NOTIFICATIONS,
      async (event) => {
        await processNotificationEvent(event);
      },
      10
    );
    console.log('[notify-worker] Consuming q.notifications with 100/s SMS rate limit + WhatsApp failover...');
  })();
}
