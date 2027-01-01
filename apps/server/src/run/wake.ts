import { type SQL, sql } from 'drizzle-orm'
import type { Settings, Tx } from '../service/context.js'

/** 接続先の空きとは関係なく、時刻か出来事で進む工程。s は step_execution */
export const held = sql`(s.status = 'WAITING' or (s.status = 'READY' and (s.endpoint_id is null or s.observed_business_date is distinct from s.expected_business_date)))`

/**
 * 条件に合う工程を、次の確認時刻より先に調べさせる。確認時刻を今にするため、後から届く予定のジョブは何もせずに終わる。
 * 処理中の工程は待たない。その工程は、次の確認時刻に調べ直す。
 */
export async function rouse(tx: Tx, settings: Pick<Settings, 'enqueue'>, where: SQL): Promise<number> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    update step_execution set next_check_at = ${new Date().toISOString()}::timestamptz where id in (
      select s.id from step_execution s join execution_attempt a on a.id = s.attempt_id join execution e on e.id = a.execution_id where ${where} for update of s skip locked) returning id`)
  await settings.enqueue(tx, rows.map((r) => r.id))
  return rows.length
}
