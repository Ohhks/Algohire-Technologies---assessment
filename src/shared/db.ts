import { Pool } from 'pg';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import * as schema from '../db/schema.js';
import { config } from '../shared/config.js';

export type DbType = ReturnType<typeof drizzlePg<typeof schema>>;

let dbInstance: DbType | null = null;
let pgPool: Pool | null = null;
let pgliteClient: PGlite | null = null;

/**
 * Returns the active Drizzle database instance.
 * Uses real PostgreSQL (`pg`) in Docker/production, or embedded PGlite (WASM Postgres)
 * when USE_EMBEDDED_INFRA=1 for zero-dependency local automated testing.
 */
export async function getDb(): Promise<DbType> {
  if (dbInstance) return dbInstance;

  if (config.useEmbeddedInfra) {
    pgliteClient = new PGlite();
    await pgliteClient.waitReady;
    dbInstance = drizzlePglite(pgliteClient, { schema }) as unknown as DbType;
    return dbInstance;
  }

  pgPool = new Pool({
    connectionString: config.databaseUrl,
    max: 25,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });
  dbInstance = drizzlePg(pgPool, { schema });
  return dbInstance;
}

/**
 * Executes raw SQL (used by migration scripts and test assertions).
 */
export async function execSql(sqlText: string): Promise<void> {
  await getDb();
  if (pgliteClient) {
    await pgliteClient.exec(sqlText);
  } else if (pgPool) {
    await pgPool.query(sqlText);
  }
}

export async function closeDb(): Promise<void> {
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
  if (pgliteClient) {
    await pgliteClient.close();
    pgliteClient = null;
  }
  dbInstance = null;
}
