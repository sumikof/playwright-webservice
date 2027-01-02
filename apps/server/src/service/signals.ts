import { and, desc, eq, sql } from 'drizzle-orm'
import { externalSignal } from '../db/schema/index.js'
import { rouse } from '../run/wake.js'
import { audit, type Ctx, type Queryable, requireRole } from './context.js'
import { requireEnvironment } from './environments.js'
import { AppError } from './errors.js'

export type SignalView = { id: string; key: string; dedupeKey: string; payload: unknown; receivedAt: Date }

const PER_MINUTE = 600
/** 外部の仕組みの誤りで送り続けられても、DBを埋めない。正しい通知は、間隔を空けて送り直せば届く */
export async function limitInbound(db: Queryable, projectId: string): Promise<void> {
  const { rows } = await db.execute<{ n: number }>(sql`select (select count(*) from external_signal where project_id = ${projectId} and received_at > now() - interval '1 minute')::int
    + (select count(*) from environment_observation o join environment e on e.id = o.environment_id where e.project_id = ${projectId} and o.source = 'notification' and o.observed_at > now() - interval '1 minute')::int as n`)
  if (rows[0]!.n >= PER_MINUTE) throw new AppError('RATE_LIMITED', `通知が多すぎます（1分に${PER_MINUTE}件まで）。間隔を空けて送り直してください`)
}

/** 待機より先に届いても失わないよう、保存してから待っている工程を起こす。同じ dedupeKey の二度目は何もしない */
export async function receiveSignal(ctx: Ctx, projectId: string, environmentId: string, key: string, input: { dedupeKey: string; payload: Record<string, unknown> }): Promise<{ duplicate: boolean }> {
  const { db, actor, settings } = ctx
  await requireRole(db, actor, projectId, 'executor')
  await limitInbound(db, projectId)
  return db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    const [row] = await tx.insert(externalSignal).values({ projectId, environmentId, key, ...input }).onConflictDoNothing().returning({ id: externalSignal.id })
    if (!row) return { duplicate: true }
    const waiting = await rouse(tx, settings, sql`a.project_id = ${projectId} and a.finished_at is null and e.environment_id = ${environmentId} and s.status = 'WAITING'
        and exists (select 1 from wait_condition w where w.step_execution_id = s.id and w.satisfied_at is null and w.kind = 'signal' and w.config->>'key' = ${key})`)
    await audit(tx, actor, { action: 'signal.receive', projectId, targetType: 'environment', targetId: environmentId, detail: { key, dedupeKey: input.dedupeKey, waiting } })
    return { duplicate: false }
  })
}

export async function listSignals({ db, actor }: Ctx, projectId: string, environmentId: string): Promise<SignalView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  await requireEnvironment(db, projectId, environmentId)
  const s = externalSignal
  return db.select({ id: s.id, key: s.key, dedupeKey: s.dedupeKey, payload: s.payload, receivedAt: s.receivedAt }).from(s).where(and(eq(s.projectId, projectId), eq(s.environmentId, environmentId))).orderBy(desc(s.receivedAt)).limit(50)
}
