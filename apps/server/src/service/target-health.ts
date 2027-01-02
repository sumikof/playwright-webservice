import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { appUser, environment, environmentObservation, systemEndpoint, targetSystem } from '../db/schema/index.js'
import { EngineError } from '../engine/client.js'
import type { Logger } from '../logger.js'
import { audit, type Ctx, type Queryable, requireRole, type Settings } from './context.js'
import { endpointClient, requireEnvironment } from './environments.js'
import { AppError, notFound } from './errors.js'

/** 何の版か。対象システム、そのDBの構成、playwright-api とシナリオ */
export const BUILD_KINDS = ['system', 'db', 'api'] as const
export type BuildKind = (typeof BUILD_KINDS)[number]
export type Builds = Partial<Record<BuildKind, string>>
export type HealthView = { ok: boolean; message: string | null; checkedAt: Date } | null
export type BuildsView = Partial<Record<BuildKind, { value: string; observedAt: Date }>>
export type BuildRecord = { kind: BuildKind; value: string; source: string; observedAt: Date; recordedBy: string | null }

const o = environmentObservation
const textOf = (v: unknown): string => (v as { text: string }).text

/** 今の版。環境と対象システムごとの、最後の記録 */
export async function latestBuilds(db: Queryable, where: { projectId: string; environmentId?: string; systemId?: string }): Promise<{ environmentId: string; systemId: string; builds: BuildsView }[]> {
  const rows = await db.selectDistinctOn([o.environmentId, o.systemId, o.key], { environmentId: o.environmentId, systemId: o.systemId, key: o.key, value: o.value, observedAt: o.observedAt }).from(o)
    .where(and(eq(o.projectId, where.projectId), eq(o.kind, 'build'), where.environmentId ? eq(o.environmentId, where.environmentId) : undefined, where.systemId ? eq(o.systemId, where.systemId) : undefined))
    .orderBy(o.environmentId, o.systemId, o.key, desc(o.observedAt), desc(o.id))
  return [...Map.groupBy(rows, (r) => `${r.environmentId}/${r.systemId}`).values()].map((g) => ({
    environmentId: g[0]!.environmentId, systemId: g[0]!.systemId!,
    builds: Object.fromEntries(g.flatMap((r) => (textOf(r.value) ? [[r.key, { value: textOf(r.value), observedAt: r.observedAt }]] : []))),
  }))
}
/** 実行の記録に残す、送る時点の版 */
export async function buildsAt(db: Queryable, projectId: string, environmentId: string, systemId: string): Promise<Builds | null> {
  const [now] = await latestBuilds(db, { projectId, environmentId, systemId })
  const entries = Object.entries(now?.builds ?? {}).map(([k, v]) => [k, v.value])
  return entries.length > 0 ? Object.fromEntries(entries) as Builds : null
}

/** 環境に入っている版を記録する。変わったものだけを、履歴に加える。空にすると「分からない」に戻す */
export async function recordBuilds({ db, actor }: Ctx, projectId: string, environmentId: string, systemId: string, input: Partial<Record<BuildKind, string | undefined>>): Promise<void> {
  await requireRole(db, actor, projectId, 'executor')
  await db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    const [system] = await tx.select({ id: targetSystem.id }).from(targetSystem).where(and(eq(targetSystem.projectId, projectId), eq(targetSystem.id, systemId), isNull(targetSystem.archivedAt))).for('update')
    if (!system) throw notFound()
    const now = (await latestBuilds(tx, { projectId, environmentId, systemId }))[0]?.builds ?? {}
    const changed = BUILD_KINDS.filter((k) => input[k] !== undefined && input[k] !== (now[k]?.value ?? ''))
    if (changed.length === 0) return
    await tx.insert(o).values(changed.map((k) => ({ projectId, environmentId, systemId, kind: 'build' as const, key: k, value: { text: input[k]! }, source: actor.channel === 'api' ? 'notification' as const : 'manual' as const, observedAt: new Date(), recordedBy: actor.userId })))
    await audit(tx, actor, { action: 'build.record', projectId, targetType: 'environment', targetId: environmentId, detail: { systemId, ...Object.fromEntries(changed.map((k) => [k, input[k]])) } })
  })
}

export async function listBuilds({ db, actor }: Ctx, projectId: string, environmentId: string, systemId: string): Promise<BuildRecord[]> {
  await requireRole(db, actor, projectId, 'viewer')
  await requireEnvironment(db, projectId, environmentId)
  const rows = await db.select({ kind: o.key, value: o.value, source: o.source, observedAt: o.observedAt, recordedBy: appUser.displayName }).from(o).leftJoin(appUser, eq(appUser.id, o.recordedBy))
    .where(and(eq(o.projectId, projectId), eq(o.environmentId, environmentId), eq(o.systemId, systemId), eq(o.kind, 'build'))).orderBy(desc(o.observedAt), desc(o.id)).limit(100)
  return rows.map((r) => ({ ...r, kind: r.kind as BuildKind, value: textOf(r.value) }))
}

type Endpoint = typeof systemEndpoint.$inferSelect
/** 接続先の稼働を確かめ、いまの状態を残す。履歴には、変わったときだけ加える */
export async function probe(ctx: { db: Db; settings: Pick<Settings, 'secrets' | 'allowedHosts'> }, endpoint: Endpoint): Promise<{ ok: boolean; message: string; elapsedMs: number }> {
  const { db } = ctx
  const started = performance.now()
  let message = '接続できました'
  let build: string | undefined
  let ok = true
  try {
    build = await (await endpointClient(ctx, endpoint)).health()
  } catch (err) {
    if (!(err instanceof EngineError) && !(err instanceof AppError)) throw err
    ok = false
    message = err.message
  }
  const elapsedMs = Math.round(performance.now() - started)
  const at = { projectId: endpoint.projectId, environmentId: endpoint.environmentId, systemId: endpoint.systemId, source: 'api' as const, observedAt: new Date() }
  await db.transaction(async (tx) => {
    const [before] = await tx.select({ ok: systemEndpoint.healthOk }).from(systemEndpoint).where(eq(systemEndpoint.id, endpoint.id)).for('update')
    if (!before) return
    await tx.update(systemEndpoint).set({ healthOk: ok, healthMessage: ok ? null : message, healthCheckedAt: at.observedAt }).where(eq(systemEndpoint.id, endpoint.id))
    if (before.ok !== ok) await tx.insert(o).values({ ...at, kind: 'health', value: { ok }, error: ok ? null : message })
    // 版を返す playwright-api なら、人が書かなくても記録する
    if (build && build !== (await latestBuilds(tx, at))[0]?.builds.api?.value) await tx.insert(o).values({ ...at, kind: 'build', key: 'api', value: { text: build } })
  })
  return { ok, message, elapsedMs }
}

const LOCK = 7_204_002
/** 使っている接続先の稼働を、定期的に確かめる。複数の Worker があっても、1つだけが行う */
export async function probeAll(deps: { db: Db; settings: Pick<Settings, 'secrets' | 'allowedHosts'> }, logger: Logger): Promise<void> {
  await deps.db.transaction(async (lock) => {
    const { rows } = await lock.execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(${LOCK}) as ok`)
    if (!rows[0]!.ok) return
    const due = (await deps.db.select({ e: systemEndpoint }).from(systemEndpoint).innerJoin(environment, eq(environment.id, systemEndpoint.environmentId)).innerJoin(targetSystem, eq(targetSystem.id, systemEndpoint.systemId))
      .where(and(eq(systemEndpoint.enabled, true), isNull(environment.archivedAt), isNull(targetSystem.archivedAt)))).map((r) => r.e)
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let e; (e = due.pop()); ) await probe(deps, e).catch((err: unknown) => logger.error({ err }, 'could not record the state of an endpoint'))
    }))
  })
}
export function startProbes(deps: { db: Db; settings: Pick<Settings, 'secrets' | 'allowedHosts'> }, logger: Logger, every = 300_000): () => Promise<void> {
  let stopped = false
  let timer: NodeJS.Timeout
  let running: Promise<void> = Promise.resolve()
  const tick = (): void => {
    running = probeAll(deps, logger).catch((err: unknown) => logger.error({ err }, 'checking endpoints failed')).then(() => { if (!stopped) timer = setTimeout(tick, every) })
  }
  tick()
  return async () => { stopped = true; clearTimeout(timer); await running }
}
