import { and, eq, isNotNull, lt, sql } from 'drizzle-orm'
import { artifact, userSession, executionAttempt, idempotencyRecord, importJob, loginThrottle, pendingIdentity, project } from '../db/schema/index.js'
import type { Db } from '../db/client.js'
import type { Logger } from '../logger.js'
import type { ArtifactStore } from '../artifact-store.js'
import { audit, type Ctx, type Queryable, requireRole } from './context.js'
import { conflict, notFound } from './errors.js'

export type RetentionView = { evidenceDays: number | null; version: number; /** 保存している証跡 */ files: number; bytes: number }

/** 期限を過ぎた証跡。動いている試行と、「残す」とした試行は含めない */
const overdue = (projectId: string, days: number) => sql`
  from artifact f join step_execution s on s.id = f.step_execution_id join execution_attempt a on a.id = s.attempt_id
  where f.project_id = ${projectId} and f.status = 'available' and a.finished_at < now() - make_interval(days => ${days}) and not a.keep_evidence`

async function view(db: Queryable, projectId: string): Promise<RetentionView> {
  const [row] = await db.select({ evidenceDays: project.evidenceDays, version: project.version }).from(project).where(eq(project.id, projectId))
  const [total] = await db.select({ files: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${artifact.sizeBytes}), 0)::float8` }).from(artifact).where(and(eq(artifact.projectId, projectId), eq(artifact.status, 'available')))
  return { ...row!, ...total! }
}

export async function getRetention({ db, actor }: Ctx, projectId: string): Promise<RetentionView> {
  await requireRole(db, actor, projectId, 'admin')
  return view(db, projectId)
}

/** その日数にすると、次の後始末で消える証跡 */
export async function previewRetention({ db, actor }: Ctx, projectId: string, days: number): Promise<{ files: number; bytes: number; attempts: number }> {
  await requireRole(db, actor, projectId, 'admin')
  const { rows } = await db.execute<{ files: number; bytes: number; attempts: number }>(sql`select count(*)::int as files, coalesce(sum(f.size_bytes), 0)::float8 as bytes, count(distinct a.id)::int as attempts ${overdue(projectId, days)}`)
  return rows[0]!
}

export async function setRetention({ db, actor }: Ctx, projectId: string, version: number, evidenceDays: number | null): Promise<RetentionView> {
  await requireRole(db, actor, projectId, 'admin')
  return db.transaction(async (tx) => {
    const changed = await tx.update(project).set({ evidenceDays, version: sql`${project.version} + 1` }).where(and(eq(project.id, projectId), eq(project.version, version))).returning({ id: project.id })
    if (changed.length === 0) throw conflict(await view(tx, projectId))
    await audit(tx, actor, { action: 'retention.set', projectId, targetType: 'project', targetId: projectId, detail: { evidenceDays } })
    return view(tx, projectId)
  })
}

/** 障害の調査中など、期限が来ても証跡を消さない試行にする */
export async function keepEvidence({ db, actor }: Ctx, projectId: string, attemptId: string, keep: boolean): Promise<void> {
  await requireRole(db, actor, projectId, 'executor')
  await db.transaction(async (tx) => {
    const rows = await tx.update(executionAttempt).set({ keepEvidence: keep }).where(and(eq(executionAttempt.projectId, projectId), eq(executionAttempt.id, attemptId))).returning({ id: executionAttempt.id })
    if (rows.length === 0) throw notFound()
    await audit(tx, actor, { action: 'attempt.keep_evidence', projectId, targetType: 'attempt', targetId: attemptId, detail: { keep } })
  })
}

/** 試行の証跡がいつ消えるか。消さないときは null */
export async function evidenceExpiry(db: Queryable, projectId: string, a: { finishedAt: Date | null; keepEvidence: boolean }): Promise<Date | null> {
  if (!a.finishedAt || a.keepEvidence) return null
  const [row] = await db.select({ days: project.evidenceDays }).from(project).where(eq(project.id, projectId))
  return row?.days ? new Date(a.finishedAt.getTime() + row.days * 86_400_000) : null
}

const BATCH = 200
/**
 * 期限を過ぎた証跡を消す。先にファイルを消してから記録を変える。途中で止まっても、次の回に同じ所からやり直せる。
 * 「残す」への変更とすれ違って消さないよう、試行をロックしてから確かめる。
 */
export async function expireEvidence(db: Db, store: ArtifactStore, stopped: () => boolean = () => false): Promise<number> {
  let total = 0
  for (const p of await db.select({ id: project.id, days: project.evidenceDays }).from(project).where(isNotNull(project.evidenceDays))) {
    let count = 0
    for (;;) {
      if (stopped()) break
      const done = await db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ id: string; key: string }>(sql`select f.id, f.storage_key as key ${overdue(p.id, p.days!)} order by f.id limit ${BATCH} for update of f, a skip locked`)
        if (rows.length === 0) return 0
        for (const r of rows) await store.remove(r.key)
        await tx.execute(sql`update artifact set status = 'expired', status_reason = ${`保持期間（${p.days}日）を過ぎたため削除しました`}, storage_key = null where id = any(${sql.param(rows.map((r) => r.id))}::uuid[])`)
        return rows.length
      })
      count += done
      if (done < BATCH) break
    }
    if (count > 0) await audit(db, { channel: 'worker' }, { action: 'artifact.expire', projectId: p.id, targetType: 'project', targetId: p.id, detail: { files: count, evidenceDays: p.days } })
    total += count
  }
  return total
}

/** 期限が切れて、もう使わない記録。監査と結果は消さない */
export async function cleanRecords(db: Db): Promise<void> {
  const ago = (interval: string) => sql`now() - ${interval}::interval`
  await db.delete(userSession).where(lt(userSession.expiresAt, ago('1 day')))
  await db.delete(idempotencyRecord).where(lt(idempotencyRecord.expiresAt, ago('1 day')))
  await db.delete(loginThrottle).where(lt(loginThrottle.updatedAt, ago('1 day')))
  // 取り込む前の内容には業務データが入るため、期限が来たら消す。反映した記録は残す
  await db.update(importJob).set({ status: 'expired', plan: {} }).where(and(eq(importJob.status, 'previewed'), lt(importJob.expiresAt, new Date())))
  await db.delete(pendingIdentity).where(lt(pendingIdentity.lastSeenAt, ago('180 days')))
}

const LOCK = 7_204_001
const STALE_PART = 86_400_000
/** 1時間ごとの後始末。複数の Worker があっても、1つだけが行う */
export function startHousekeeping(db: Db, store: ArtifactStore | undefined, logger: Logger, every = 3_600_000): () => Promise<void> {
  let stopped = false
  let timer: NodeJS.Timeout
  const once = async (): Promise<void> => {
    await db.transaction(async (lock) => {
      const { rows } = await lock.execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(${LOCK}) as ok`)
      if (!rows[0]!.ok) return
      await cleanRecords(db)
      if (!store) return
      const files = await expireEvidence(db, store, () => stopped)
      const parts = await store.removeUnfinished(STALE_PART)
      if (files + parts > 0) logger.info({ files, parts }, 'removed old evidence')
    })
  }
  let running: Promise<void> = Promise.resolve()
  const tick = (): void => {
    running = once().catch((err: unknown) => logger.error({ err }, 'housekeeping failed')).then(() => { if (!stopped) timer = setTimeout(tick, every) })
  }
  tick()
  return async () => { stopped = true; clearTimeout(timer); await running }
}
