import { type SQL, sql } from 'drizzle-orm'
import type { Settings, Tx } from '../service/context.js'

/** 接続先の空きとは関係なく、時刻か出来事で進む工程。s は step_execution */
export const held = sql`(s.status = 'WAITING' or (s.status = 'READY' and (s.endpoint_id is null or s.observed_business_date is distinct from s.expected_business_date)))`

/**
 * 条件に合う工程を、次の確認時刻より先に調べさせる。確認時刻を今にするため、後から届く予定のジョブは何もせずに終わる。
 * 処理中の工程は待たない。出来事の前の状態で調べて「まだ」と記録することがあるため、終わった後にもう一度調べさせる。
 */
export async function rouse(tx: Tx, settings: Pick<Settings, 'enqueue'>, where: SQL): Promise<number> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    update step_execution set next_check_at = ${new Date().toISOString()}::timestamptz where id in (
      select s.id from step_execution s join execution_attempt a on a.id = s.attempt_id join execution e on e.id = a.execution_id where ${where} for update of s skip locked) returning id`)
  await settings.enqueue(tx, rows.map((r) => r.id))
  const { rows: busy } = await tx.execute<{ id: string }>(sql`
    select s.id from step_execution s join execution_attempt a on a.id = s.attempt_id join execution e on e.id = a.execution_id where ${where} and s.id <> all(${sql.param(rows.map((r) => r.id))}::uuid[])`)
  await settings.enqueue(tx, busy.map((r) => r.id), 0, true)
  return rows.length + busy.length
}
