import crypto from 'node:crypto';
import { isNull, asc, inArray } from 'drizzle-orm';
import { portalOutbox, opsOutbox } from '../db/schema.js';
import { getDb, type DbType } from './db.js';
import { publishEvent } from './broker.js';
import { config } from './config.js';

type OutboxTable = 'portal' | 'ops';

/**
 * Transactional Outbox Writer.
 * Called INSIDE the same PostgreSQL transaction as the domain state change.
 * Guarantees a service's state and the events it announces NEVER disagree,
 * even if the process crashes right after committing!
 */
export async function recordOutboxEvent(
  tx: DbType | Parameters<Parameters<DbType['transaction']>[0]>[0],
  target: OutboxTable,
  params: {
    eventType: string;
    correlationId: string;
    payload: Record<string, unknown>;
    schemaVersion?: number;
    eventId?: string;
  }
): Promise<string> {
  const eventId = params.eventId || `evt-${crypto.randomUUID()}`;
  const table = target === 'portal' ? portalOutbox : opsOutbox;

  await (tx as DbType).insert(table).values({
    eventId,
    eventType: params.eventType,
    schemaVersion: params.schemaVersion ?? 2,
    correlationId: params.correlationId,
    payload: params.payload,
  });

  return eventId;
}

/**
 * Drains unpublished rows from portal_outbox & ops_outbox and publishes them to RabbitMQ.
 * Safe to call on a timer (outbox-relay worker) OR immediately in embedded test mode.
 */
export async function flushOutbox(target?: OutboxTable): Promise<number> {
  const db = await getDb();
  let publishedCount = 0;

  const tables: { name: OutboxTable; table: typeof portalOutbox | typeof opsOutbox }[] =
    target === 'portal'
      ? [{ name: 'portal', table: portalOutbox }]
      : target === 'ops'
        ? [{ name: 'ops', table: opsOutbox }]
        : [
            { name: 'portal', table: portalOutbox },
            { name: 'ops', table: opsOutbox },
          ];

  for (const entry of tables) {
    const pending = await db
      .select()
      .from(entry.table)
      .where(isNull(entry.table.publishedAt))
      .orderBy(asc(entry.table.id))
      .limit(100);

    if (pending.length === 0) continue;

    const publishedIds: number[] = [];
    for (const row of pending) {
      const payloadObj = row.payload as Record<string, unknown>;
      const priority = typeof payloadObj.priority === 'number' ? payloadObj.priority : 5;
      await publishEvent(
        {
          eventId: row.eventId,
          eventType: row.eventType,
          schemaVersion: row.schemaVersion,
          correlationId: row.correlationId,
          occurredAt: row.createdAt.toISOString(),
          payload: payloadObj,
        },
        priority
      );
      publishedIds.push(row.id);
    }

    if (publishedIds.length > 0) {
      await db
        .update(entry.table)
        .set({ publishedAt: new Date() })
        .where(inArray(entry.table.id, publishedIds));
      publishedCount += publishedIds.length;
    }
  }

  return publishedCount;
}

/**
 * Convenience helper for embedded testing: flushes outbox immediately after commits.
 */
export async function maybeFlushEmbedded(): Promise<void> {
  if (config.useEmbeddedInfra) {
    await flushOutbox();
  }
}
