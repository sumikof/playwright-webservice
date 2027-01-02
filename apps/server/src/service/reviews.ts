import type { Verdict } from '@pws/shared'
import { desc, eq, sql } from 'drizzle-orm'
import { appUser, failureCause, failureNote, manualReview } from '../db/schema/index.js'
import { audit, type Ctx, type Queryable, requireRole, type Tx } from './context.js'
import { AppError, notFound } from './errors.js'
import { notify } from '../run/attempt.js'

export type FailureCause = (typeof failureCause.enumValues)[number]
/** verdict が null の記録は、それまでの手動判定の取り消し */
export type ReviewView = { verdict: Verdict | null; comment: string; by: string; at: Date }
export type FailureView = { cause: FailureCause; ticketId: string | null; ticketUrl: string | null; comment: string; by: string; at: Date }

type Target = { id: string; manual: Verdict | null }
/** 終わった最新の試行だけを対象にし、ほかの操作と直列にする */
async function lockFinished(tx: Tx, projectId: string, attemptIds: readonly string[]): Promise<Target[]> {
  const ids = [...new Set(attemptIds)]
  const { rows } = await tx.execute<Target & { finished: boolean; cancelled: boolean; latest: boolean }>(sql`
    select a.id, a.manual_verdict as manual, a.finished_at is not null as finished, a.status = 'CANCELLED' as cancelled, a.attempt_no = e.attempt_count as latest
    from execution_attempt a join execution e on e.id = a.execution_id where a.project_id = ${projectId} and a.id = any(${sql.param(ids)}::uuid[]) order by a.id for update of a`)
  if (rows.length !== ids.length) throw notFound()
  const bad = (n: number, why: string): void => { if (n > 0) throw new AppError('INVALID_STATE', `${ids.length > 1 ? `${n}件は、` : ''}${why}`) }
  bad(rows.filter((r) => !r.finished).length, 'まだ終わっていません')
  bad(rows.filter((r) => r.cancelled).length, '取り消した実行のため、記録できません')
  bad(rows.filter((r) => !r.latest).length, '最新の試行ではありません。最新の結果に記録してください')
  return rows
}

/** 手動判定。自動の判定は書き換えず、記録を追加する。集計には手動判定を使う */
export async function reviewAttempts(ctx: Ctx, projectId: string, { attemptIds, verdict, comment }: { attemptIds: string[]; verdict: 'PASS' | 'FAIL' | 'SKIP' | null; comment: string }): Promise<{ recorded: number }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  return ctx.db.transaction(async (tx) => {
    const rows = (await lockFinished(tx, projectId, attemptIds)).filter((r) => verdict !== null || r.manual !== null)
    if (rows.length === 0) throw new AppError('INVALID_STATE', '取り消す手動判定がありません')
    await recordReview(tx, ctx.actor.userId, projectId, rows.map((r) => r.id), verdict, comment)
    await audit(tx, ctx.actor, { action: 'attempt.review', projectId, detail: { attempts: rows.length, attemptIds: rows.slice(0, 100).map((r) => r.id), verdict } })
    await notify(tx, projectId)
    return { recorded: rows.length }
  })
}

/** 記録を加え、試行と実行に反映する。初回の判定は、最初に何が起きたかを残すため変えない */
export async function recordReview(tx: Tx, userId: string, projectId: string, ids: string[], verdict: Verdict | null, comment: string): Promise<void> {
  await tx.insert(manualReview).values(ids.map((attemptId) => ({ projectId, attemptId, verdict, comment, reviewerId: userId })))
  const list = sql`any(${sql.param(ids)}::uuid[])`
  await tx.execute(sql`update execution_attempt set manual_verdict = ${verdict}::verdict, version = version + 1 where id = ${list}`)
  await tx.execute(sql`update execution e set latest_verdict = coalesce(a.manual_verdict, a.verdict), version = e.version + 1 from execution_attempt a where a.execution_id = e.id and a.attempt_no = e.attempt_count and a.id = ${list}`)
}

export async function noteFailure(ctx: Ctx, projectId: string, { attemptIds, ...note }: { attemptIds: string[]; cause: FailureCause; ticketId: string | null; ticketUrl: string | null; comment: string }): Promise<{ recorded: number }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  return ctx.db.transaction(async (tx) => {
    const rows = await lockFinished(tx, projectId, attemptIds)
    await tx.insert(failureNote).values(rows.map((r) => ({ ...note, projectId, attemptId: r.id, authorId: ctx.actor.userId })))
    await audit(tx, ctx.actor, { action: 'attempt.failure_note', projectId, detail: { attempts: rows.length, attemptIds: rows.slice(0, 100).map((r) => r.id), cause: note.cause, ticketId: note.ticketId } })
    await notify(tx, projectId)
    return { recorded: rows.length }
  })
}

/** 1つの試行の記録。新しい順 */
export async function loadRecords(db: Queryable, attemptId: string): Promise<{ reviews: ReviewView[]; failures: FailureView[] }> {
  const [reviews, failures] = await Promise.all([
    db.select({ verdict: manualReview.verdict, comment: manualReview.comment, by: appUser.displayName, at: manualReview.reviewedAt }).from(manualReview).innerJoin(appUser, eq(appUser.id, manualReview.reviewerId)).where(eq(manualReview.attemptId, attemptId)).orderBy(desc(manualReview.reviewedAt)),
    db.select({ cause: failureNote.cause, ticketId: failureNote.ticketId, ticketUrl: failureNote.ticketUrl, comment: failureNote.comment, by: appUser.displayName, at: failureNote.at }).from(failureNote).innerJoin(appUser, eq(appUser.id, failureNote.authorId)).where(eq(failureNote.attemptId, attemptId)).orderBy(desc(failureNote.at)),
  ])
  return { reviews, failures }
}
