import type { CellValue } from '@pws/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { environmentStateCheck, environmentStateSource,
  businessCalendar, endpointOperation, environment, environmentValue, operation, operationContract, secret, systemEndpoint, targetSystem, testSpec, testStep,
} from '../db/schema/index.js'
import { EngineError, isAllowedUrl, PlaywrightApiClient } from '../engine/client.js'
import { contentHash, type ContractChange, diffContract } from '../engine/contract.js'
import { audit, type Ctx, type Queryable, requireRole, type Settings } from './context.js'
import { AppError, conflict, invalid, type Issue, notFound, uniqueOr } from './errors.js'
import type { SecretBox } from './secret-box.js'
import { type BuildsView, type HealthView, latestBuilds, probe } from './target-health.js'

const one = <T>(rows: T[]): T => {
  const [row] = rows
  if (row === undefined) throw notFound()
  return row
}

// ---- 対象システム ----

const systemColumns = { id: targetSystem.id, code: targetSystem.code, name: targetSystem.name, version: targetSystem.version }
export type SystemView = { id: string; code: string; name: string; version: number }

export async function listSystems({ db, actor }: Ctx, projectId: string): Promise<SystemView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return db.select(systemColumns).from(targetSystem).where(and(eq(targetSystem.projectId, projectId), isNull(targetSystem.archivedAt))).orderBy(asc(targetSystem.code))
}

export async function createSystem({ db, actor }: Ctx, projectId: string, input: { code: string; name: string }): Promise<SystemView> {
  await requireRole(db, actor, projectId, 'admin')
  return uniqueOr(
    db.transaction(async (tx) => {
      const row = one(await tx.insert(targetSystem).values({ projectId, ...input }).returning(systemColumns))
      await audit(tx, actor, { action: 'system.create', projectId, targetType: 'system', targetId: row.id, detail: input })
      return row
    }),
    'code', '同じコードがすでに使われています',
  )
}

/** 名称の変更と保管。使っている仕様や実行の記録が残るため、削除はしない */
export async function updateSystem({ db, actor }: Ctx, projectId: string, id: string, version: number, patch: { name?: string | undefined; archived?: boolean | undefined }): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await db.transaction(async (tx) => {
    const where = and(eq(targetSystem.projectId, projectId), eq(targetSystem.id, id))
    const rows = await tx.update(targetSystem).set({ ...(patch.name !== undefined && { name: patch.name }), ...(patch.archived !== undefined && { archivedAt: patch.archived ? new Date() : null }), version: sql`${targetSystem.version} + 1` }).where(and(where, eq(targetSystem.version, version))).returning({ id: targetSystem.id })
    if (rows.length === 0) throw conflict(one(await tx.select(systemColumns).from(targetSystem).where(where)))
    await audit(tx, actor, { action: 'system.update', projectId, targetType: 'system', targetId: id, detail: patch })
  })
}

// ---- 環境と接続先 ----

export type EndpointView = {
  systemId: string; apiBaseUrl: string; authSecret: string | null; maxConcurrency: number; allowSensitive: boolean; enabled: boolean
  version: number; lastSyncedAt: Date | null; /** 最後に稼働を確かめた結果 */ health: HealthView; /** 入っている版 */ builds: BuildsView
}
export type EnvironmentView = { id: string; name: string; calendarId: string | null; version: number; endpoints: EndpointView[] }

export async function listEnvironments({ db, actor }: Ctx, projectId: string): Promise<EnvironmentView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const envs = await db
    .select({ id: environment.id, name: environment.name, calendarId: environment.calendarId, version: environment.version })
    .from(environment)
    .where(and(eq(environment.projectId, projectId), isNull(environment.archivedAt)))
    .orderBy(asc(environment.name))
  const endpoints = await db
    .select({
      environmentId: systemEndpoint.environmentId, systemId: systemEndpoint.systemId, apiBaseUrl: systemEndpoint.apiBaseUrl, authSecret: secret.name,
      maxConcurrency: systemEndpoint.maxConcurrency, allowSensitive: systemEndpoint.allowSensitive, enabled: systemEndpoint.enabled, version: systemEndpoint.version,
      healthOk: systemEndpoint.healthOk, healthMessage: systemEndpoint.healthMessage, healthCheckedAt: systemEndpoint.healthCheckedAt,
      lastSyncedAt: sql<Date | null>`(select max(${endpointOperation.lastSyncedAt}) from ${endpointOperation} where ${endpointOperation.endpointId} = ${systemEndpoint.id})`.mapWith(endpointOperation.lastSyncedAt),
    })
    .from(systemEndpoint)
    .leftJoin(secret, eq(secret.id, systemEndpoint.authSecretId))
    .where(eq(systemEndpoint.projectId, projectId))
  const builds = await latestBuilds(db, { projectId })
  return envs.map((e) => ({
    ...e,
    endpoints: endpoints.filter((p) => p.environmentId === e.id).map(({ environmentId, healthOk, healthMessage, healthCheckedAt, ...p }) => ({
      ...p, health: healthCheckedAt && { ok: !!healthOk, message: healthMessage, checkedAt: healthCheckedAt }, builds: builds.find((b) => b.environmentId === environmentId && b.systemId === p.systemId)?.builds ?? {},
    })),
  }))
}

export async function createEnvironment({ db, actor }: Ctx, projectId: string, input: { name: string }): Promise<{ id: string }> {
  await requireRole(db, actor, projectId, 'admin')
  return uniqueOr(
    db.transaction(async (tx) => {
      const row = one(await tx.insert(environment).values({ projectId, ...input }).returning({ id: environment.id }))
      await audit(tx, actor, { action: 'environment.create', projectId, targetType: 'environment', targetId: row.id, detail: input })
      return row
    }),
    'name', '同じ名前がすでに使われています',
  )
}

export async function updateEnvironment(
  { db, actor }: Ctx, projectId: string, id: string, version: number, patch: { name?: string | undefined; archived?: boolean | undefined; calendarId?: string | null | undefined },
): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await uniqueOr(
    db.transaction(async (tx) => {
      const where = and(eq(environment.projectId, projectId), eq(environment.id, id))
      if (patch.calendarId && (await tx.$count(businessCalendar, and(eq(businessCalendar.projectId, projectId), eq(businessCalendar.id, patch.calendarId)))) === 0) throw invalid('calendarId', 'カレンダーが見つかりません')
      const rows = await tx
        .update(environment)
        .set({ ...(patch.name !== undefined && { name: patch.name }), ...(patch.calendarId !== undefined && { calendarId: patch.calendarId }), ...(patch.archived !== undefined && { archivedAt: patch.archived ? new Date() : null }), version: sql`${environment.version} + 1` })
        .where(and(where, eq(environment.version, version)))
        .returning({ id: environment.id })
      if (rows.length === 0) throw conflict(one(await tx.select({ name: environment.name, version: environment.version }).from(environment).where(where)))
      await audit(tx, actor, { action: 'environment.update', projectId, targetType: 'environment', targetId: id, detail: patch })
    }),
    'name', '同じ名前がすでに使われています',
  )
}

/** プロジェクト内の利用中の環境であることを確かめる */
export async function requireEnvironment(db: Queryable, projectId: string, id: string): Promise<void> {
  one(await db.select({ id: environment.id }).from(environment).where(and(eq(environment.projectId, projectId), eq(environment.id, id), isNull(environment.archivedAt))))
}

const findSecretId = async (db: Queryable, projectId: string, name: string, path: string): Promise<string> => {
  const [row] = await db.select({ id: secret.id }).from(secret).where(and(eq(secret.projectId, projectId), eq(secret.name, name)))
  if (!row) throw invalid(path, 'この名前の秘密値は登録されていません')
  return row.id
}

export interface EndpointInput {
  apiBaseUrl: string
  authSecret?: string | null | undefined
  maxConcurrency: number
  allowSensitive: boolean
  enabled: boolean
}

/** version=0 は新規。既存のものは版が一致したときだけ更新する */
export async function putEndpoint(
  { db, actor, settings }: Ctx, projectId: string, environmentId: string, systemId: string, version: number, input: EndpointInput,
): Promise<{ version: number }> {
  await requireRole(db, actor, projectId, 'admin')
  if (!isAllowedUrl(input.apiBaseUrl, settings.allowedHosts)) {
    throw invalid('apiBaseUrl', '接続を許可されていないホストか、URLの形が不正です。許可するホストはサーバーの設定(ENGINE_ALLOWED_HOSTS)で決まります')
  }
  return db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    one(await tx.select({ id: targetSystem.id }).from(targetSystem).where(and(eq(targetSystem.projectId, projectId), eq(targetSystem.id, systemId))))
    const { authSecret, ...rest } = input
    const values = { ...rest, authSecretId: authSecret ? await findSecretId(tx, projectId, authSecret, 'authSecret') : null }
    const key = and(eq(systemEndpoint.environmentId, environmentId), eq(systemEndpoint.systemId, systemId))
    const [before] = await tx.select({ apiBaseUrl: systemEndpoint.apiBaseUrl, authSecretId: systemEndpoint.authSecretId }).from(systemEndpoint).where(key)
    const [row] = version === 0
      ? await tx.insert(systemEndpoint).values({ projectId, environmentId, systemId, ...values }).onConflictDoNothing().returning({ version: systemEndpoint.version })
      : await tx.update(systemEndpoint).set({ ...values, version: sql`${systemEndpoint.version} + 1` }).where(and(key, eq(systemEndpoint.version, version))).returning({ version: systemEndpoint.version })
    if (!row) {
      throw conflict(one(await tx.select({ apiBaseUrl: systemEndpoint.apiBaseUrl, maxConcurrency: systemEndpoint.maxConcurrency, allowSensitive: systemEndpoint.allowSensitive, enabled: systemEndpoint.enabled, version: systemEndpoint.version }).from(systemEndpoint).where(key)))
    }
    if (before && (before.apiBaseUrl !== values.apiBaseUrl || before.authSecretId !== values.authSecretId)) {
      // 前の接続先で調べた業務日付やバッチの状態を、新しい接続先のものとみなさない。調べている途中の結果も使わない
      const sources = await tx.update(environmentStateSource).set({ configuredAt: new Date() })
        .where(and(eq(environmentStateSource.environmentId, environmentId), sql`${environmentStateSource.operationId} in (select id from operation where system_id = ${systemId})`)).returning({ id: environmentStateSource.id })
      if (sources.length > 0) await tx.delete(environmentStateCheck).where(inArray(environmentStateCheck.sourceId, sources.map((x) => x.id)))
    }
    await audit(tx, actor, { action: 'endpoint.set', projectId, targetType: 'environment', targetId: environmentId, detail: { systemId, ...input } })
    return row
  })
}

// ---- 秘密値 ----

const requireBox = ({ settings }: Pick<Access, 'settings'>): SecretBox => {
  if (!settings.secrets) throw new AppError('INVALID_STATE', '秘密値の暗号鍵(SECRET_KEYS)がサーバーに設定されていません')
  return settings.secrets
}
const secretContext = (projectId: string, id: string): string => `${projectId}:${id}`

export type SecretView = { name: string; updatedAt: Date }
export async function listSecrets({ db, actor }: Ctx, projectId: string): Promise<SecretView[]> {
  await requireRole(db, actor, projectId, 'admin')
  return db.select({ name: secret.name, updatedAt: secret.updatedAt }).from(secret).where(eq(secret.projectId, projectId)).orderBy(asc(secret.name))
}

export async function putSecret(ctx: Ctx, projectId: string, name: string, value: string): Promise<void> {
  const { db, actor } = ctx
  await requireRole(db, actor, projectId, 'admin')
  const box = requireBox(ctx)
  await db.transaction(async (tx) => {
    const [{ id }] = (await tx
      .insert(secret)
      .values({ projectId, name, ciphertext: '', keyId: '' })
      .onConflictDoUpdate({ target: [secret.projectId, secret.name], set: { updatedAt: new Date() } })
      .returning({ id: secret.id })) as [{ id: string }]
    await tx.update(secret).set({ ...box.seal(value, secretContext(projectId, id)), updatedBy: actor.userId, updatedAt: new Date(), version: sql`${secret.version} + 1` }).where(eq(secret.id, id))
    await audit(tx, actor, { action: 'secret.set', projectId, targetType: 'secret', targetId: name })
  })
}

export async function deleteSecret({ db, actor }: Ctx, projectId: string, name: string): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await db.transaction(async (tx) => {
    const id = one(await tx.select({ id: secret.id }).from(secret).where(and(eq(secret.projectId, projectId), eq(secret.name, name))).for('update')).id
    const used = await tx.select({ id: systemEndpoint.id }).from(systemEndpoint).where(eq(systemEndpoint.authSecretId, id))
    const values = await tx.select({ key: environmentValue.key }).from(environmentValue).where(eq(environmentValue.secretId, id))
    if (used.length + values.length > 0) throw new AppError('INVALID_STATE', `使用中のため削除できません（接続先 ${used.length}件、環境別の値 ${values.length}件）`)
    await tx.delete(secret).where(eq(secret.id, id))
    await audit(tx, actor, { action: 'secret.delete', projectId, targetType: 'secret', targetId: name })
  })
}

/** 復号した値を使う直前だけ呼ぶ。応答・ログ・監査に入れない */
/** トランザクションの中からも使えるようにする */
export interface Access { db: Queryable; settings: Pick<Settings, 'secrets' | 'allowedHosts'> }
export async function openSecret(ctx: Access, projectId: string, id: string): Promise<string> {
  const row = one(await ctx.db.select().from(secret).where(and(eq(secret.projectId, projectId), eq(secret.id, id))))
  const box = requireBox(ctx)
  try {
    return box.open(row, secretContext(projectId, id))
  } catch {
    throw new AppError('INVALID_STATE', '秘密値を復号できません。サーバーの暗号鍵の設定を、管理者に確認してください')
  }
}

// ---- 環境別の値 ----

export type EnvironmentValueView = { key: string; value: CellValue | null; secretName: string | null; version: number }
export async function listValues({ db, actor }: Ctx, projectId: string, environmentId: string): Promise<EnvironmentValueView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  await requireEnvironment(db, projectId, environmentId)
  const rows = await db
    .select({ key: environmentValue.key, value: environmentValue.value, secretName: secret.name, version: environmentValue.version })
    .from(environmentValue)
    .leftJoin(secret, eq(secret.id, environmentValue.secretId))
    .where(eq(environmentValue.environmentId, environmentId))
    .orderBy(asc(environmentValue.key))
  return rows as EnvironmentValueView[]
}

export async function putValue(
  { db, actor }: Ctx, projectId: string, environmentId: string, key: string, version: number, input: { value: CellValue } | { secretName: string },
): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    const values = 'secretName' in input ? { value: null, secretId: await findSecretId(tx, projectId, input.secretName, 'secretName') } : { value: input.value, secretId: null }
    const where = and(eq(environmentValue.environmentId, environmentId), eq(environmentValue.key, key))
    const rows = version === 0
      ? await tx.insert(environmentValue).values({ projectId, environmentId, key, ...values }).onConflictDoNothing().returning({ key: environmentValue.key })
      : await tx.update(environmentValue).set({ ...values, version: sql`${environmentValue.version} + 1` }).where(and(where, eq(environmentValue.version, version))).returning({ key: environmentValue.key })
    if (rows.length === 0) throw conflict(one(await tx.select({ value: environmentValue.value, version: environmentValue.version }).from(environmentValue).where(where)))
    await audit(tx, actor, { action: 'environment.value_set', projectId, targetType: 'environment', targetId: environmentId, detail: { key, ...input } })
  })
}

export async function deleteValue({ db, actor }: Ctx, projectId: string, environmentId: string, key: string): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await db.transaction(async (tx) => {
    one(await tx.delete(environmentValue).where(and(eq(environmentValue.projectId, projectId), eq(environmentValue.environmentId, environmentId), eq(environmentValue.key, key))).returning({ key: environmentValue.key }))
    await audit(tx, actor, { action: 'environment.value_delete', projectId, targetType: 'environment', targetId: environmentId, detail: { key } })
  })
}

// ---- 疎通確認と同期 ----

async function openEndpoint(ctx: Ctx, projectId: string, environmentId: string, systemId: string): Promise<{ id: string; client: PlaywrightApiClient }> {
  await requireEnvironment(ctx.db, projectId, environmentId)
  const row = one(await ctx.db.select().from(systemEndpoint).where(and(eq(systemEndpoint.projectId, projectId), eq(systemEndpoint.environmentId, environmentId), eq(systemEndpoint.systemId, systemId))))
  return { id: row.id, client: await endpointClient(ctx, row) }
}

/** 許可一覧は登録後に変わることがあるため、使うたびに確かめる */
export async function endpointClient(ctx: Access, row: { projectId: string; apiBaseUrl: string; authSecretId: string | null }): Promise<PlaywrightApiClient> {
  if (!isAllowedUrl(row.apiBaseUrl, ctx.settings.allowedHosts)) throw new AppError('INVALID_STATE', 'この接続先のホストは、サーバーの設定で許可されていません')
  return new PlaywrightApiClient({ baseUrl: row.apiBaseUrl, token: row.authSecretId ? await openSecret(ctx, row.projectId, row.authSecretId) : undefined })
}

export async function checkEndpoint(ctx: Ctx, projectId: string, environmentId: string, systemId: string): Promise<{ ok: boolean; message: string; elapsedMs: number }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'admin')
  await requireEnvironment(ctx.db, projectId, environmentId)
  return probe(ctx, one(await ctx.db.select().from(systemEndpoint).where(and(eq(systemEndpoint.projectId, projectId), eq(systemEndpoint.environmentId, environmentId), eq(systemEndpoint.systemId, systemId)))))
}

type OperationRef = { kind: 'scenario' | 'query'; externalId: string; summary: string }
export interface SyncResult {
  added: OperationRef[]
  changed: (OperationRef & { changes: ContractChange[] })[]
  missing: OperationRef[]
  restored: OperationRef[]
  unchanged: number
  /** 契約が変わった・消えた操作を使っているテスト仕様 */
  affectedSpecs: { id: string; code: string; name: string }[]
  issues: Issue[]
}

export async function syncEndpoint(ctx: Ctx, projectId: string, environmentId: string, systemId: string, dryRun: boolean): Promise<SyncResult> {
  const { db, actor } = ctx
  await requireRole(db, actor, projectId, 'designer')
  const { id: endpointId, client } = await openEndpoint(ctx, projectId, environmentId, systemId)
  const { entries, issues } = await client.fetchCatalog().catch((err: unknown) => {
    throw err instanceof EngineError ? new AppError('INVALID_STATE', `操作の一覧を取得できませんでした。${err.message}`) : err
  })
  return db.transaction(async (tx) => {
    // 同じシステムの操作を、別の環境の同期と同時に作らない
    await tx.select({ id: targetSystem.id }).from(targetSystem).where(eq(targetSystem.id, systemId)).for('update')
    const known = await tx
      .select({
        id: operation.id, kind: operation.kind, externalId: operation.externalId, summary: operation.summary, linked: endpointOperation.operationId,
        missingSince: endpointOperation.missingSince, hash: operationContract.contentHash, inputSchema: operationContract.inputSchema, outputSchema: operationContract.outputSchema,
      })
      .from(operation)
      .leftJoin(endpointOperation, and(eq(endpointOperation.operationId, operation.id), eq(endpointOperation.endpointId, endpointId)))
      .leftJoin(operationContract, eq(operationContract.id, endpointOperation.contractId))
      .where(eq(operation.systemId, systemId))
    const byKey = new Map(known.map((k) => [`${k.kind}:${k.externalId}`, k]))
    const result: SyncResult = { added: [], changed: [], missing: [], restored: [], unchanged: 0, affectedSpecs: [], issues }
    const affected: string[] = []
    const now = new Date()

    for (const e of entries) {
      const key = `${e.kind}:${e.externalId}`
      const ref = { kind: e.kind, externalId: e.externalId, summary: e.summary }
      const prev = byKey.get(key)
      byKey.delete(key)
      const hash = contentHash({ input: e.inputSchema, output: e.outputSchema })
      if (!prev?.linked) result.added.push(ref)
      else if (prev.hash !== hash) {
        result.changed.push({ ...ref, changes: diffContract(prev, e) })
        affected.push(prev.id)
      } else if (prev.missingSince) result.restored.push(ref)
      else result.unchanged++
      if (dryRun) continue

      const shown = { summary: e.summary, tags: e.tags }
      const operationId = prev?.id ?? one(
        // 名前付きクエリは読取専用。シナリオは既存APIが副作用を示さないため、管理者が分類するまで更新系として扱う
        await tx.insert(operation).values({ projectId, systemId, kind: e.kind, externalId: e.externalId, sideEffect: e.kind === 'query' ? 'read' : 'unclassified', ...shown }).returning({ id: operation.id }),
      ).id
      if (prev) await tx.update(operation).set(shown).where(eq(operation.id, operationId))
      await tx.insert(operationContract).values({ operationId, contentHash: hash, inputSchema: e.inputSchema, outputSchema: e.outputSchema }).onConflictDoNothing()
      const contractId = one(await tx.select({ id: operationContract.id }).from(operationContract).where(and(eq(operationContract.operationId, operationId), eq(operationContract.contentHash, hash)))).id
      const link = { contractId, lastSyncedAt: now, missingSince: null }
      await tx.insert(endpointOperation).values({ projectId, endpointId, operationId, ...link }).onConflictDoUpdate({ target: [endpointOperation.endpointId, endpointOperation.operationId], set: link })
    }

    // 契約を読み取れなかったものは「消えた」とは扱わない
    const unreadable = new Set(issues.map((i) => i.path))
    const gone = [...byKey].filter(([key, k]) => k.linked && !k.missingSince && !unreadable.has(key)).map(([, k]) => k)
    result.missing = gone.map(({ kind, externalId, summary }) => ({ kind, externalId, summary }))
    affected.push(...gone.map((k) => k.id))
    if (!dryRun && gone.length > 0) {
      await tx.update(endpointOperation).set({ missingSince: now }).where(and(eq(endpointOperation.endpointId, endpointId), inArray(endpointOperation.operationId, gone.map((g) => g.id))))
    }
    if (affected.length > 0) {
      result.affectedSpecs = await tx
        .selectDistinct({ id: testSpec.id, code: testSpec.code, name: testSpec.name })
        .from(testStep)
        .innerJoin(testSpec, eq(testSpec.id, testStep.specId))
        .where(and(inArray(testStep.operationId, affected), isNull(testSpec.archivedAt)))
        .orderBy(asc(testSpec.code))
    }
    if (!dryRun) {
      await audit(tx, actor, {
        action: 'operation.sync', projectId, targetType: 'environment', targetId: environmentId,
        detail: { systemId, added: result.added.length, changed: result.changed.map((c) => c.externalId), missing: result.missing.map((m) => m.externalId) },
      })
    }
    return result
  })
}

// ---- 操作の目録 ----

export type OperationView = {
  id: string; systemId: string; kind: 'scenario' | 'query'; externalId: string; summary: string; category: string | null; tags: string[]
  sideEffect: 'read' | 'write' | 'unclassified'; enabled: boolean; version: number; environments: { environmentId: string; contractId: string; missing: boolean }[]
}

export async function listOperations({ db, actor }: Ctx, projectId: string): Promise<OperationView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const ops = await db.select().from(operation).where(eq(operation.projectId, projectId)).orderBy(asc(operation.kind), asc(operation.externalId))
  const links = await db
    .select({ operationId: endpointOperation.operationId, environmentId: systemEndpoint.environmentId, contractId: endpointOperation.contractId, missing: sql<boolean>`${endpointOperation.missingSince} is not null` })
    .from(endpointOperation)
    .innerJoin(systemEndpoint, eq(systemEndpoint.id, endpointOperation.endpointId))
    .where(eq(endpointOperation.projectId, projectId))
  return ops.map(({ projectId: _, ...o }) => ({ ...o, environments: links.filter((l) => l.operationId === o.id).map(({ operationId: _o, ...l }) => l) }))
}

export type ContractView = { id: string; environmentIds: string[]; inputSchema: unknown; outputSchema: unknown }
export async function getContracts({ db, actor }: Ctx, projectId: string, operationId: string): Promise<ContractView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  one(await db.select({ id: operation.id }).from(operation).where(and(eq(operation.projectId, projectId), eq(operation.id, operationId))))
  const rows = await db
    .select({ id: operationContract.id, environmentId: systemEndpoint.environmentId, inputSchema: operationContract.inputSchema, outputSchema: operationContract.outputSchema })
    .from(endpointOperation)
    .innerJoin(operationContract, eq(operationContract.id, endpointOperation.contractId))
    .innerJoin(systemEndpoint, eq(systemEndpoint.id, endpointOperation.endpointId))
    .where(eq(endpointOperation.operationId, operationId))
  return [...Map.groupBy(rows, (r) => r.id).values()].map((g) => ({ id: g[0]!.id, inputSchema: g[0]!.inputSchema, outputSchema: g[0]!.outputSchema, environmentIds: g.map((r) => r.environmentId) }))
}

export interface OperationPatch {
  sideEffect?: 'read' | 'write' | 'unclassified' | undefined
  category?: string | null | undefined
  enabled?: boolean | undefined
}

export async function updateOperation({ db, actor }: Ctx, projectId: string, id: string, version: number, patch: OperationPatch): Promise<void> {
  // 副作用の分類を誤ると二重登録につながるため、管理者だけが変更できる
  await requireRole(db, actor, projectId, patch.sideEffect === undefined && patch.enabled === undefined ? 'designer' : 'admin')
  await db.transaction(async (tx) => {
    const where = and(eq(operation.projectId, projectId), eq(operation.id, id))
    const rows = await tx.update(operation).set({ ...patch, version: sql`${operation.version} + 1` }).where(and(where, eq(operation.version, version))).returning({ id: operation.id })
    if (rows.length === 0) {
      throw conflict(one(await tx.select({ sideEffect: operation.sideEffect, category: operation.category, enabled: operation.enabled, version: operation.version }).from(operation).where(where)))
    }
    await audit(tx, actor, { action: 'operation.update', projectId, targetType: 'operation', targetId: id, detail: patch })
  })
}
