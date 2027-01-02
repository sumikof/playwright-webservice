import { and, eq, isNotNull, lt, sql } from 'drizzle-orm'
import { artifact, userSession, executionAttempt, idempotencyRecord, importJob, loginThrottle, pendingIdentity, project } from '../db/schema/index.js'
import type { Db } from '../db/client.js'
import type { Logger } from '../logger.js'
import type { ArtifactStore } from '../artifact-store.js'
import { audit, type Ctx, type Queryable, requireRole } from './context.js'
import { conflict, notFound } from './errors.js'

export type RetentionView = { evidenceDays: number | null; version: number; /** 保存している証跡 */ files: number; bytes: number }

/** 期限を過ぎた証跡。復元の後に「取得できない」とした記録も、後でファイルが戻ることがあるため含める。動いている試行と、「残す」とした試行は含めない */
const overdue = (projectId: string, days: number) => sql`
  from artifact f join step_execution s on s.id = f.step_execution_id join execution_attempt a on a.id = s.attempt_id
  where f.project_id = ${projectId} and f.status in ('available', 'unavailable') and f.storage_key is not null and a.finished_at < now() - make_interval(days => ${days}) and not a.keep_evidence`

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
const MAX_FAILED = 1000
/**
 * 期限を過ぎた証跡を消す。先にファイルを消してから記録を変える。途中で止まっても、次の回に同じ所からやり直せる。
 * 「残す」や保持期間の変更とすれ違って消さないよう、毎回ロックしてから確かめる。消せないファイルがあっても、ほかは続ける。
 */
export async function expireEvidence(db: Db, store: ArtifactStore, logger: Logger, stopped: () => boolean = () => false): Promise<number> {
  let total = 0
  for (const { id: projectId } of await db.select({ id: project.id }).from(project).where(isNotNull(project.evidenceDays))) {
    const failed: string[] = []
    try {
      while (!stopped()) {
        const taken = await db.transaction(async (tx) => {
          const [now] = await tx.select({ days: project.evidenceDays }).from(project).where(eq(project.id, projectId)).for('share')
          if (!now?.days) return 0
          const { rows } = await tx.execute<{ id: string; key: string }>(sql`select f.id, f.storage_key as key ${overdue(projectId, now.days)} and f.id <> all(${sql.param(failed)}::uuid[]) order by f.id limit ${BATCH} for update of f, a skip locked`)
          const removed: string[] = []
          for (const r of rows) {
            try { await store.remove(r.key); removed.push(r.id) } catch (err) {
              failed.push(r.id)
              logger.error({ err, artifactId: r.id }, 'could not remove expired evidence')
            }
          }
          if (removed.length > 0) {
            await tx.execute(sql`update artifact set status = 'expired', status_reason = ${`保持期間（${now.days}日）を過ぎたため削除しました`}, storage_key = null where id = any(${sql.param(removed)}::uuid[])`)
            await audit(tx, { channel: 'worker' }, { action: 'artifact.expire', projectId, targetType: 'project', targetId: projectId, detail: { files: removed.length, evidenceDays: now.days } })
          }
          total += removed.length
          return rows.length
        })
        // 保存先の全体が使えないときに、残りの全てを試さない
        if (taken < BATCH || failed.length >= MAX_FAILED) break
      }
    } catch (err) {
      logger.error({ err, projectId }, 'could not expire evidence')
    }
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
  // 環境の観測は、次の観測で役目を終える。いまの値と、バッチの業務日付ごとの最後の値は残す
  await db.execute(sql`delete from environment_observation d where d.observed_at < ${ago('60 days')} and d.kind <> 'build' and exists (
    select 1 from environment_observation n where n.environment_id = d.environment_id and n.kind = d.kind and n.key = d.key and n.system_id is not distinct from d.system_id and n.observed_at > d.observed_at and (d.kind <> 'batch' or n.value->>'date' is not distinct from d.value->>'date'))`)
  // 通知は、始まった後の試行だけが使う。半年を超えて待つ試行はないものとする
  await db.execute(sql`delete from external_signal where received_at < ${ago('180 days')}`)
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
      const files = await expireEvidence(db, store, logger, () => stopped)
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
