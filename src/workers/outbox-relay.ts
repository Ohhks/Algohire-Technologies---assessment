import { fileURLToPath } from 'node:url';
import { flushOutbox } from '../shared/outbox.js';
import { runMigrations } from '../db/migrate.js';

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  (async () => {
    await runMigrations();
    console.log('[outbox-relay] Polling transactional outboxes every 250ms...');
    setInterval(async () => {
      try {
        await flushOutbox();
      } catch (err) {
        console.error('[outbox-relay] Error flushing outbox:', err);
      }
    }, 250);
  })();
}
