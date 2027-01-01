import { sql } from 'drizzle-orm'
import { fromDrizzle, PgBoss } from 'pg-boss'
import type { Enqueue } from './service/context.js'

export const STEP_QUEUE = 'step'

/** ジョブは配送だけを担い、正本は step_execution に置く(ADR-0002) */
export function createQueue(connectionString: string, opts: { migrate?: boolean; max?: number; supervise?: boolean } = {}): PgBoss {
  const migrate = opts.migrate ?? false
  return new PgBoss({ connectionString, max: opts.max ?? 5, migrate, createSchema: migrate, supervise: opts.supervise ?? !migrate, schedule: false, useListenNotify: true })
}

/** 表とキューを用意する。DDL権限のあるマイグレーションからだけ呼ぶ */
export async function migrateQueue(connectionString: string): Promise<void> {
  const boss = createQueue(connectionString, { migrate: true })
  await boss.start()
  // 失敗したジョブの再試行はしない。掃引が正本から登録し直す
  await boss.createQueue(STEP_QUEUE, { retryLimit: 0, expireInSeconds: 180, deleteAfterSeconds: 3600, notify: true })
  await boss.stop({ graceful: false })
}

export const enqueueWith = (boss: PgBoss): Enqueue => async (tx, stepIds, afterSeconds = 0, force = false) => {
  if (stepIds.length > 0) await boss.insert(STEP_QUEUE, stepIds.map((id) => ({ data: { id, ...(force && { force }) }, startAfter: afterSeconds })), { db: fromDrizzle(tx, sql) })
}
