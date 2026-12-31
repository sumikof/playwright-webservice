import { and, eq, lt, sql } from 'drizzle-orm'
import { idempotencyRecord } from '../db/schema/index.js'
import { contentHash } from '../engine/contract.js'
import type { Actor, Tx } from './context.js'
import { AppError } from './errors.js'

/**
 * 応答を受け取れずに再送された要求を、二重に処理しない。更新と同じトランザクションで記録する。
 * 同じキーが同時に届いた場合、後の要求は先の要求の完了を待つ(主キーの挿入が待たされる)。
 */
export async function once<T>(tx: Tx, actor: Actor, key: string, request: unknown, work: () => Promise<T>): Promise<T> {
  const requestHash = contentHash(request)
  const where = and(eq(idempotencyRecord.userId, actor.userId), eq(idempotencyRecord.key, key))
  await tx.delete(idempotencyRecord).where(and(where, lt(idempotencyRecord.expiresAt, new Date())))
  const inserted = await tx
    .insert(idempotencyRecord)
    .values({ userId: actor.userId, key, requestHash, status: 'done', expiresAt: sql`now() + interval '24 hours'` })
    .onConflictDoNothing()
    .returning({ key: idempotencyRecord.key })
  if (inserted.length === 0) {
    const [prev] = await tx.select().from(idempotencyRecord).where(where)
    if (prev?.requestHash !== requestHash) throw new AppError('PRECONDITION_FAILED', '同じ Idempotency-Key が、別の内容の要求で使われています')
    return prev.response as T
  }
  const response = await work()
  await tx.update(idempotencyRecord).set({ response }).where(where)
  return response
}
