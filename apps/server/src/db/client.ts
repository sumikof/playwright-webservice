import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import * as schema from './schema/index.js'

export type Db = NodePgDatabase<typeof schema>

export function createDb(connectionString: string): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max: 10 })
  return { db: drizzle(pool, { schema }), pool }
}

export const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))
