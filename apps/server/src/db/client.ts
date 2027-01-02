import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { Logger } from '../logger.js'
import pg from 'pg'
import * as schema from './schema/index.js'

export type Db = NodePgDatabase<typeof schema>

export function createDb(connectionString: string, max = 10): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({
    // 短い問い合わせを多数の利用者が同時に使う。実行時コンパイルと並列実行は、1件の負荷を増やし、同時利用で遅くなる
    options: '-c jit=off -c max_parallel_workers_per_gather=0',
    connectionString, max, connectionTimeoutMillis: 5000,
  })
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

/** マイグレーションより先に起動しても、終わるまで待ってから処理を始める。待つ間の停止要求には、すぐに従う */
export async function waitUntilReady(ready: () => Promise<void>, logger: Logger): Promise<void> {
  const leave = (): void => process.exit(0)
  process.once('SIGTERM', leave)
  process.once('SIGINT', leave)
  for (let warned = false; ; warned = true) {
    try {
      await ready()
      break
    } catch (err) {
      if (!warned) logger.warn({ err }, 'waiting for the database')
      await sleep(2000)
    }
  }
  process.off('SIGTERM', leave)
  process.off('SIGINT', leave)
}
