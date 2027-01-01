import { and, desc, eq, sql } from 'drizzle-orm'
import { externalSignal } from '../db/schema/index.js'
import { audit, type Ctx, requireRole } from './context.js'
import { requireEnvironment } from './environments.js'

export type SignalView = { id: string; key: string; dedupeKey: string; payload: unknown; receivedAt: Date }

/** 待機より先に届いても失わないよう、保存してから待っている工程を起こす。同じ dedupeKey の二度目は何もしない */
export async function receiveSignal(ctx: Ctx, projectId: string, environmentId: string, key: string, input: { dedupeKey: string; payload: Record<string, unknown> }): Promise<{ duplicate: boolean }> {
  const { db, actor, settings } = ctx
  await requireRole(db, actor, projectId, 'executor')
  return db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    const [row] = await tx.insert(externalSignal).values({ projectId, environmentId, key, ...input }).onConflictDoNothing().returning({ id: externalSignal.id })
    if (!row) return { duplicate: true }
    const { rows } = await tx.execute<{ id: string }>(sql`
      select s.id from step_execution s join execution_attempt a on a.id = s.attempt_id join execution e on e.id = a.execution_id
      where a.project_id = ${projectId} and a.finished_at is null and e.environment_id = ${environmentId} and s.status = 'WAITING'
        and exists (select 1 from wait_condition w where w.step_execution_id = s.id and w.satisfied_at is null and w.kind = 'signal' and w.config->>'key' = ${key})`)
    await settings.enqueue(tx, rows.map((r) => r.id))
    await audit(tx, actor, { action: 'signal.receive', projectId, targetType: 'environment', targetId: environmentId, detail: { key, dedupeKey: input.dedupeKey, waiting: rows.length } })
    return { duplicate: false }
  })
}

export async function listSignals({ db, actor }: Ctx, projectId: string, environmentId: string): Promise<SignalView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  await requireEnvironment(db, projectId, environmentId)
  const s = externalSignal
  return db.select({ id: s.id, key: s.key, dedupeKey: s.dedupeKey, payload: s.payload, receivedAt: s.receivedAt }).from(s).where(and(eq(s.projectId, projectId), eq(s.environmentId, environmentId))).orderBy(desc(s.receivedAt)).limit(50)
}
