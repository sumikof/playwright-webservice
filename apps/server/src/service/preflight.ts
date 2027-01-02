import { type CellValue, conditionalSteps, type Definition, type ExpandIssue, hasRole, ruleOf, type SideEffect, UNSET, validateCell, type Values, waitChecks, todayInTokyo } from '@pws/shared'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { endpointOperation, environment, environmentValue, operation, operationContract, sharedDataRow, sharedDataSet, systemEndpoint, targetSystem, testCase } from '../db/schema/index.js'
import { EMPTY_EXPECTED, isMeaningless, SECRET_IN_CHECK } from '../verify/evaluate.js'
import { buildInput } from '../verify/input.js'
import { type EnvEntry, resolveBinding, type Scope, type SharedAsset, sharedRows } from '../verify/scope.js'
import { type Ctx, type Queryable, requireRole } from './context.js'
import { type DatePlan, type DatePreset, datePresets, lastUsedDay, planDates, refreshBusinessDate } from './dates.js'
import { notFound } from './errors.js'
import { loadExpanded } from './specs.js'
import { bindingsIn, callsOf, checksIn, operationsIn, rulesIn, rulesOf } from './steps.js'

export interface Finding { level: 'error' | 'warning'; /** 工程の参照名、または列の参照名 */ at: string; message: string }
export interface Assets { shared: Record<string, SharedAsset>; env: Record<string, EnvEntry> }

/** その環境で参照できる値。共通データの行は、環境別の値を全環境の値に重ねる */
export async function loadAssets(db: Queryable, projectId: string, environmentId: string): Promise<Assets> {
  // トランザクションの中からも呼ぶため、1つずつ問い合わせる
  const sets = await db.select().from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), isNull(sharedDataSet.archivedAt)))
  const rows = await db.select().from(sharedDataRow).where(and(eq(sharedDataRow.projectId, projectId), or(isNull(sharedDataRow.environmentId), eq(sharedDataRow.environmentId, environmentId))))
  const values = await db.select().from(environmentValue).where(eq(environmentValue.environmentId, environmentId))
  const layered = (setId: string): Record<string, Values> => {
    const own = rows.filter((r) => r.setId === setId)
    return Object.fromEntries([...own.filter((r) => !r.environmentId), ...own.filter((r) => r.environmentId)].reduce((m, r) => m.set(r.key, { ...m.get(r.key), ...r.values }), new Map<string, Values>()))
  }
  return {
    shared: Object.fromEntries(sets.map((s) => [s.code, { columns: s.columns as SharedAsset['columns'], rows: layered(s.id) }])),
    env: Object.fromEntries(values.map((v) => [v.key, v.secretId ? { secretId: v.secretId } : { value: v.value as CellValue }])),
  }
}

/** 試行に残すのは、使う値だけ。ほかの値の変更で「編集前」にしない */
export const pickEnv = (env: Assets['env'], keys: Iterable<string>): Assets['env'] => Object.fromEntries([...keys].sort().flatMap((k) => (Object.hasOwn(env, k) ? [[k, env[k]!]] : [])))

export interface Target {
  operationId: string; kind: 'scenario' | 'query'; externalId: string; name: string; sideEffect: SideEffect; systemName: string
  /** null = この環境に接続先がないか、同期していない */
  endpoint: { id: string; enabled: boolean; allowSensitive: boolean; authSecretId: string | null } | null
  contract: { id: string; inputSchema: unknown; outputSchema: unknown } | null
  available: boolean
}
/** 工程が使う操作の、その環境での接続先と契約 */
export async function loadTargets(db: Queryable, projectId: string, environmentId: string, ids: readonly string[]): Promise<Map<string, Target>> {
  if (ids.length === 0) return new Map()
  const rows = await db
    .select({ op: operation, system: targetSystem.name, endpoint: systemEndpoint, contract: operationContract, missingSince: endpointOperation.missingSince })
    .from(operation)
    .innerJoin(targetSystem, eq(targetSystem.id, operation.systemId))
    .leftJoin(systemEndpoint, and(eq(systemEndpoint.systemId, operation.systemId), eq(systemEndpoint.environmentId, environmentId)))
    .leftJoin(endpointOperation, and(eq(endpointOperation.operationId, operation.id), eq(endpointOperation.endpointId, systemEndpoint.id)))
    .leftJoin(operationContract, eq(operationContract.id, endpointOperation.contractId))
    .where(and(eq(operation.projectId, projectId), inArray(operation.id, [...ids])))
  return new Map(rows.map((r) => [r.op.id, {
    operationId: r.op.id, kind: r.op.kind, externalId: r.op.externalId, name: r.op.summary || r.op.externalId, sideEffect: r.op.sideEffect, systemName: r.system,
    endpoint: r.endpoint && { id: r.endpoint.id, enabled: r.endpoint.enabled, allowSensitive: r.endpoint.allowSensitive, authSecretId: r.endpoint.authSecretId },
    contract: r.contract && { id: r.contract.id, inputSchema: r.contract.inputSchema, outputSchema: r.contract.outputSchema },
    available: r.op.enabled && !!r.contract && !r.missingSince,
  }]))
}

/** ケースによらない問題。1件でもエラーがあれば、どのケースも実行できない */
export function checkSetup(def: Definition, targets: ReadonlyMap<string, Target>, issues: readonly ExpandIssue[] = []): Finding[] {
  const out: Finding[] = issues.map((i) => ({ level: 'error', at: i.key, message: i.message }))
  const add = (level: Finding['level'], at: string, message: string): void => void out.push({ level, at, message })
  if (def.steps.length === 0) add('error', '', '手順がありません。「手順」で操作を追加してください')
  else if (!def.steps.some((s) => s.assertions.some((a) => a.enabled))) add('warning', '', '検証がないため、合否は決まらず「要確認」になります')
  for (const s of def.steps) {
    for (const call of callsOf(s)) {
    const t = targets.get(call.operationId)
    if (!t) add('error', s.key, '操作が見つかりません')
    else if (!t.endpoint) add('error', s.key, `この環境に「${t.systemName}」の接続先がありません`)
    else if (!t.endpoint.enabled) add('error', s.key, `「${t.systemName}」の接続先は無効になっています`)
    else if (!t.available) add('error', s.key, `操作「${t.name}」は、この環境では使えません。操作の同期を確認してください`)
    else if (call.queryOnly && t.kind !== 'query') add('error', s.key, `${s.name}: 待機の条件に使えるのは、照会だけです`)
    }
  }
  return out
}

/** ケースの値で実行できるかを、送信する形まで組み立てて調べる */
export function checkCase(def: Definition, targets: ReadonlyMap<string, Target>, assets: Assets, values: Values): Finding[] {
  const out: Finding[] = []
  const add = (level: Finding['level'], at: string, message: string): void => void out.push({ level, at, message })
  const conditional = conditionalSteps(def.steps)
  for (const c of def.columns) {
    const issue = validateCell(values[c.key] ?? UNSET, ruleOf(c))
    if (issue) add('error', c.key, issue === 'required' ? `${c.title}: 必須項目が未設定です` : issue === 'undecided' ? `${c.title}: 期待値が未確定です` : `${c.title}: 値の形式が正しくありません`)
  }
  const scope: Scope = { columns: def.columns, values, ...assets }
  for (const s of def.steps) {
    const from = out.length
    for (const call of callsOf(s)) {
      const t = targets.get(call.operationId)
      if (!t?.contract) continue
      const built = buildInput(call.inputs, t.contract.inputSchema, (b) => resolveBinding(b, scope))
      for (const i of built.issues) add(i.level, s.key, `${s.name}の入力 ${i.field}: ${i.message}`)
      if (built.sensitive.length > 0 && t.endpoint && !t.endpoint.allowSensitive) add('error', s.key, `${s.name}: 機密の値（${built.sensitive.join('、')}）を送る許可が、接続先にありません`)
    }
    if (s.kind === 'set_variable') {
      for (const v of s.set) {
        const r = resolveBinding(v.value, scope)
        if (r.state === 'ok' && r.sensitive) add('error', s.key, `${s.name}: 機密の値は変数「${v.name}」に入れられません。使う工程で直接参照してください`)
      }
    }
    const rules = rulesOf(s)
    const checks = rules.flatMap(bindingsIn)
    if (checks.map((b) => resolveBinding(b, scope)).some((r) => r.state === 'ok' && r.secret)) add('error', s.key, `${s.name}: ${SECRET_IN_CHECK}`)
    for (const c of rules.flatMap(checksIn)) {
      const sides = [c.expected, c.to].flatMap((b) => (b ? [resolveBinding(b, scope)] : []))
      if (sides.some((r) => r.state === 'ok' && isMeaningless(c, r.value))) add('error', s.key, `${s.name}: ${EMPTY_EXPECTED}`)
    }
    for (const r of rules.flatMap(rulesIn)) {
      if (!('rows' in r) || r.expected.from !== 'shared') continue
      const set = rowsIn(assets, r.expected.path, scope)
      const names = typeof set === 'string' ? undefined : set.columns.map((c) => c.key)
      const match = r.expected.match?.column
      const lacking = names && [...r.columns.map((c) => c.expected), ...(match ? [match] : [])].find((c) => !names.includes(c))
      if (typeof set === 'string') add('error', s.key, `${s.name}: ${set}`)
      else if (lacking) add('error', s.key, `${s.name}: 期待する明細の共通データに、列 ${lacking} がありません`)
    }
    const signals = s.kind === 'wait' ? waitChecks(s.condition).flatMap((c) => (c.kind === 'signal' ? [c.key] : [])) : []
    for (const b of [...(s.kind === 'set_variable' ? s.set.map((v) => v.value) : []), ...signals, ...checks]) {
      const r = resolveBinding(b, scope)
      if (r.state === 'missing') add('error', s.key, `${s.name}: ${r.message}`)
    }
    // どの枝へ進むかは、実行するまで決まらない。進まない枝の不足で、ケース全体を止めない
    if (conditional.has(s.key)) for (const f of out.slice(from)) { if (f.level === 'error') { f.level = 'warning'; f.message = `分岐でこの工程に進むと、エラーになります。${f.message}` } }
  }
  // 入力エラーの列を参照する工程は、列の側で1回だけ示す
  const badColumns = out.some((f) => f.level === 'error' && def.columns.some((c) => c.key === f.at))
  return badColumns ? out.filter((f) => !f.message.endsWith('入力エラーがあります')) : out
}

/** 共通データの行はケースによらない。ケースごとに全行を解決し直さないよう、読み込んだ資産ごとに覚える */
const resolvedRows = new WeakMap<Assets, Map<string, ReturnType<typeof sharedRows>>>()
const rowsIn = (assets: Assets, path: string, scope: Scope): ReturnType<typeof sharedRows> => {
  const known = resolvedRows.get(assets) ?? new Map<string, ReturnType<typeof sharedRows>>()
  resolvedRows.set(assets, known)
  if (!known.has(path)) known.set(path, sharedRows(path, scope))
  return known.get(path)!
}

export interface CheckResult {
  total: number
  runnable: number
  /** 業務データを変更しうる操作 */
  writes: { name: string; unclassified: boolean }[]
  setup: Finding[]
  /** バックアップから復元した結果が残り、業務画面での確認が必要な件数 */
  restored: number
  /** 業務日付を使う手順の、D0 からの日付。使わなければ null */
  dates: DatePlan | null; /** 開始日として選びやすい日 */ presets: DatePreset[]
  /** 問題のあるケースだけ */
  cases: { id: string; findings: Finding[] }[]
}

/** バックアップから復元した試行が、人の確認を受けないまま残っているケース。復元した時点の後に登録された可能性がある */
export async function restoredCases(db: Queryable, environmentId: string, caseIds: readonly string[]): Promise<string[]> {
  const { rows } = await db.execute<{ id: string }>(sql`
    select distinct e.case_id as id from execution e join execution_attempt a on a.execution_id = e.id where e.environment_id = ${environmentId} and e.case_id = any(${sql.param(caseIds)}::uuid[]) and a.restored_at is not null
      and not exists (select 1 from execution o join execution_attempt t on t.execution_id = o.id where o.case_id = e.case_id and o.environment_id = e.environment_id and t.finished_at is null)`)
  return rows.map((r) => r.id)
}

export async function checkSpec(ctx: Ctx, projectId: string, specId: string, input: { environmentId: string; caseIds: string[]; businessDate?: string | undefined }): Promise<CheckResult> {
  const { db, actor } = ctx
  const role = await requireRole(db, actor, projectId, 'viewer')
  const [env] = await db.select({ id: environment.id }).from(environment).where(and(eq(environment.projectId, projectId), eq(environment.id, input.environmentId), isNull(environment.archivedAt)))
  if (!env) throw notFound()
  const cases = await db
    .select({ id: testCase.id, values: testCase.values })
    .from(testCase)
    .where(and(eq(testCase.projectId, projectId), eq(testCase.specId, specId), isNull(testCase.deletedAt), inArray(testCase.id, input.caseIds)))
  if (cases.length !== new Set(input.caseIds).size) throw notFound()
  const { definition: def, issues } = await loadExpanded(db, projectId, specId)
  const [targets, assets] = await Promise.all([loadTargets(db, projectId, input.environmentId, operationsIn(def)), loadAssets(db, projectId, input.environmentId)])
  const values = cases.map((c) => c.values)
  // 閲覧だけの人の操作では、対象システムへ照会を送らない
  if (!input.businessDate && hasRole(role, 'executor')) await refreshBusinessDate(ctx, input.environmentId, def, values, assets)
  const dates = await planDates(db, input.environmentId, def, values, assets, input.businessDate)
  const setup = [...checkSetup(def, targets, issues), ...dates.findings]
  const checked = cases.map((c) => ({ id: c.id, findings: checkCase(def, targets, assets, c.values) }))
  const blocked = checked.filter((c) => c.findings.some((f) => f.level === 'error')).length
  return {
    total: cases.length, runnable: setup.some((f) => f.level === 'error') ? 0 : cases.length - blocked, setup, dates: dates.plan ?? null, presets: lastUsedDay(def, values, assets) === undefined ? [] : await datePresets(db, input.environmentId, dates.plan?.businessDays[0] ?? todayInTokyo()), restored: (await restoredCases(db, input.environmentId, input.caseIds)).length, cases: checked.filter((c) => c.findings.length > 0),
    writes: [...targets.values()].filter((t) => t.sideEffect !== 'read').map((t) => ({ name: t.name, unclassified: t.sideEffect === 'unclassified' })),
  }
}
