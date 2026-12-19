import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as drizzleMigrate } from 'drizzle-orm/node-postgres/migrator';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { databaseUrlFor, intEnv } from './config';
import type { ServiceName } from '@ph/contracts';

/** A database handle or a transaction: both expose the same query builder. */
export type Db = PgDatabase<any, any, any>;

export interface Database {
  db: NodePgDatabase<any>;
  pool: pg.Pool;
}

export function createDb(service: ServiceName, schema?: Record<string, unknown>): Database {
  const pool = new pg.Pool({
    connectionString: databaseUrlFor(service),
    max: intEnv('PG_POOL_MAX', 10),
    idleTimeoutMillis: 30_000,
  });
  pool.on('error', () => {
    /* a dropped idle connection is replaced on the next checkout */
  });
  const db = drizzle(pool, schema ? { schema } : {});
  return { db, pool };
}

/**
 * Applies drizzle-kit migrations under a Postgres advisory lock, so several replicas of a
 * service can start at once without racing on DDL.
 */
export async function migrateDb(database: Database, service: ServiceName, migrationsFolder: string): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [`migrate:${service}`]);
    await drizzleMigrate(database.db, { migrationsFolder });
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1))', [`migrate:${service}`]).catch(() => {});
    client.release();
  }
}

/** Lists the migration files, for the README and health output. */
export function listMigrations(folder: string): string[] {
  try {
    return readdirSync(folder).filter((f) => f.endsWith('.sql'));
  } catch {
    return [];
  }
}

export const readSql = (folder: string, file: string) => readFileSync(join(folder, file), 'utf8');
