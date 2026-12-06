import { eq } from 'drizzle-orm';
import { getDb } from './db.js';
import { systemClock } from '../db/schema.js';

/**
 * Controllable System Clock.
 * Satisfies the architecture rule: "Time is something your system can be told,
 * so the publication minute and deadlines can be tested without waiting."
 */
export async function getSystemNow(): Promise<Date> {
  const db = await getDb();
  const rows = await db.select().from(systemClock).where(eq(systemClock.id, 1));
  if (rows.length > 0 && rows[0].overrideNowIso) {
    return new Date(rows[0].overrideNowIso);
  }
  return new Date();
}

export async function getClockState(): Promise<{
  now: Date;
  overrideNowIso: string | null;
  resultsPublishAt: Date;
  activeRevision: number;
  isResultsLive: boolean;
}> {
  const db = await getDb();
  const rows = await db.select().from(systemClock).where(eq(systemClock.id, 1));
  if (rows.length === 0) {
    const future = new Date(Date.now() + 86400_000);
    return {
      now: new Date(),
      overrideNowIso: null,
      resultsPublishAt: future,
      activeRevision: 0,
      isResultsLive: false,
    };
  }
  const row = rows[0];
  const now = row.overrideNowIso ? new Date(row.overrideNowIso) : new Date();
  const resultsPublishAt = new Date(row.resultsPublishAtIso);
  return {
    now,
    overrideNowIso: row.overrideNowIso,
    resultsPublishAt,
    activeRevision: row.activeRevision,
    isResultsLive: row.activeRevision > 0 && now.getTime() >= resultsPublishAt.getTime(),
  };
}

export async function setSystemClock(params: {
  overrideNowIso?: string | null;
  resultsPublishAtIso?: string;
}): Promise<void> {
  const db = await getDb();
  const existing = await db.select().from(systemClock).where(eq(systemClock.id, 1));
  if (existing.length === 0) {
    await db.insert(systemClock).values({
      id: 1,
      overrideNowIso: params.overrideNowIso ?? null,
      resultsPublishAtIso:
        params.resultsPublishAtIso ?? new Date(Date.now() + 3600_000).toISOString(),
      activeRevision: 0,
    });
    return;
  }
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (params.overrideNowIso !== undefined) updates.overrideNowIso = params.overrideNowIso;
  if (params.resultsPublishAtIso !== undefined)
    updates.resultsPublishAtIso = params.resultsPublishAtIso;
  await db.update(systemClock).set(updates).where(eq(systemClock.id, 1));
}
