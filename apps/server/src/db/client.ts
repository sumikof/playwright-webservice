import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import * as schema from './schema/index.js'

export type Db = NodePgDatabase<typeof schema>

export function createDb(connectionString: string, max = 10): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 5000 })
  return { db: drizzle(pool, { schema }), pool }
}

export const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))

/** このコードが必要とするマイグレーションまで適用済みかを確かめる。DBが応答しない場合も一定時間で失敗する */
export function createReadyCheck(pool: pg.Pool): () => Promise<void> {
  const required = Math.max(...readMigrationFiles({ migrationsFolder }).map((m) => m.folderMillis))
  return async () => {
    const query: pg.QueryConfig & { query_timeout: number } = { text: 'select max(created_at)::text as at from drizzle.__drizzle_migrations', query_timeout: 3000 }
    const applied = Number((await pool.query<{ at: string | null }>(query)).rows[0]?.at ?? 0)
    if (applied < required) throw new Error('database schema is older than this application')
  }
}
