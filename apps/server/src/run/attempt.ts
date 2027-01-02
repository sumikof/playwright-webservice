import { aggregateVerdict, type Binding, type ColumnDef, decide, type Definition, deriveAttemptStatus, type Edge, edgesOf, type Rule, type StepDef, type StepEvent, type StepStatus, todayInTokyo, transition, type Values, type Verdict, CALENDAR_FNS } from '@pws/shared'
import { eq, inArray, sql } from 'drizzle-orm'
import { assertionResult, assetRevision, attemptAsset, environment, execution, executionAttempt, runBatch, runVariable, stepExecution, stepSubmission, systemEndpoint } from '../db/schema/index.js'
import type { Settings, Tx } from '../service/context.js'
import { AppError } from '../service/errors.js'
import { type Access, openSecret } from '../service/environments.js'
import { type Assets, loadTargets } from '../service/preflight.js'
import { loadCalendar } from '../service/calendars.js'
import { activeChecks } from '../service/state-fetch.js'
import { bindingsIn, calcsIn, callsOf, rulesIn, rulesOf, valuesOf } from '../service/steps.js'
import { ENGINE_VERSION, evaluateRule, MASK, type Outcome } from '../verify/evaluate.js'
import { referencedAssets, resolveBinding, type Resolved, type Scope, sharedRows, type Value } from '../verify/scope.js'
import { calculate } from '../verify/calc.js'
import { maskAll, masker } from './mask.js'
import { openWait } from './wait.js'
import { held, rouse } from './wake.js'

export type StepRow = typeof stepExecution.$inferSelect
export type AttemptRow = typeof executionAttempt.$inferSelect
type Patch = Partial<Pick<StepRow, 'reason' | 'nextCheckAt' | 'builds' | 'input' | 'output' | 'error' | 'verdict'>>

/** 結果に残す行数と大きさの上限。検証は切り詰める前の結果で行う */
const MAX_ROWS = 1000
const MAX_BYTES = 1024 * 1024

export const seconds = (n: number): Date => new Date(Date.now() + n * 1000)
export const EVENTS_CHANNEL = 'pws_events'
/** 進捗の変化を画面へ知らせる。業務データは載せない */
export const notify = async (tx: Tx, projectId: string): Promise<void> => void (await tx.execute(sql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify({ projectId })})`))

/**
 * 1つの試行を、ロックしたトランザクションの中で進める。
 * 工程の更新・変数・検証結果・試行の状態・ジョブの登録を、1回のコミットにまとめる。
 */
export class Attempt {
  /** 接続先に空きができたか、待つ工程が増えた */
  private readonly touched = new Set<string>()
  /** コミットと同時に、Workerへ渡す工程 */
  readonly due = new Set<string>()
  private readonly edges: ReadonlyMap<string, Edge[]>
  private scopeCache: { scope: Scope; mask: <T>(v: T) => T } | undefined

  private constructor(
    private readonly tx: Tx,
    readonly settings: Settings,
    readonly row: AttemptRow,
    readonly environmentId: string,
    /** 計画からの実行 */
    readonly planId: string | undefined,
    readonly def: Definition,
    private readonly values: Values,
    /** 手順の順に並んだ工程 */
    readonly steps: StepRow[],
  ) {
    this.edges = edgesOf(def.steps)
  }

  static async lock(tx: Tx, settings: Settings, attemptId: string): Promise<Attempt | undefined> {
    const [row] = await tx.select().from(executionAttempt).where(eq(executionAttempt.id, attemptId)).for('update')
    if (!row) return undefined
    const [exec] = await tx.select({ environmentId: execution.environmentId }).from(execution).where(eq(execution.id, row.executionId))
    const [spec] = await tx.select({ content: assetRevision.content }).from(assetRevision).where(eq(assetRevision.id, row.specRevisionId))
    const [testCase] = await tx.select({ content: assetRevision.content }).from(assetRevision).where(eq(assetRevision.id, row.caseRevisionId))
    const [batch] = await tx.select({ planId: runBatch.planId }).from(runBatch).where(eq(runBatch.id, row.batchId))
    const def = spec!.content as Definition
    const order = new Map(def.steps.map((s, i) => [s.key, i]))
    const steps = await tx.select().from(stepExecution).where(eq(stepExecution.attemptId, attemptId)).for('update')
    steps.sort((a, b) => order.get(a.stepPath)! - order.get(b.stepPath)!)
    return new Attempt(tx, settings, row, exec!.environmentId, batch?.planId ?? undefined, def, (testCase!.content as { values: Values }).values, steps)
  }

  definition(step: StepRow): StepDef {
    return this.def.steps.find((s) => s.key === step.stepPath)!
  }

  private access(): Access {
    return { db: this.tx, settings: this.settings }
  }

  /** 固定した版から参照できる値を組み立てる。秘密値は、この試行で使うものだけを復号する */
  private async scope(): Promise<{ scope: Scope; mask: <T>(v: T) => T }> {
    if (this.scopeCache) return this.scopeCache
    const frozen = await this.tx
      .select({ type: assetRevision.assetType, content: assetRevision.content })
      .from(attemptAsset)
      .innerJoin(assetRevision, eq(assetRevision.id, attemptAsset.revisionId))
      .where(eq(attemptAsset.attemptId, this.row.id))
    const shared = Object.fromEntries(frozen.filter((f) => f.type === 'shared_data').map((f) => {
      const { code, ...asset } = f.content as { code: string } & Assets['shared'][string]
      return [code, asset]
    }))
    const env = (frozen.find((f) => f.type === 'environment')?.content ?? {}) as Assets['env']
    const used = referencedAssets([this.def, this.values], { shared, env }).env
    const secrets = new Map<string, string>()
    for (const [key, entry] of Object.entries(env)) {
      if ('secretId' in entry && used.has(key)) secrets.set(entry.secretId, await openSecret(this.access(), this.row.projectId, entry.secretId))
    }
    // 接続先が認証の情報をそのまま返しても、結果に残さない
    const waiting = this.def.steps.filter((s) => s.kind === 'wait').flatMap(callsOf).map((c) => c.operationId)
    const targets = waiting.length === 0 ? [] : [...(await loadTargets(this.tx, this.row.projectId, this.environmentId, waiting)).values()]
    const endpoints = [...this.steps.flatMap((s) => (s.endpointId ? [s.endpointId] : [])), ...targets.flatMap((t) => (t.endpoint ? [t.endpoint.id] : []))]
    const auth = endpoints.length === 0 ? [] : await this.tx.selectDistinct({ id: systemEndpoint.authSecretId }).from(systemEndpoint).where(inArray(systemEndpoint.id, endpoints))
    const sent = endpoints.length === 0 ? [] : await this.tx.selectDistinct({ id: stepSubmission.authSecretId }).from(stepSubmission).where(inArray(stepSubmission.stepExecutionId, this.steps.map((s) => s.id)))
    const tokens: string[] = []
    for (const id of new Set([...auth, ...sent].flatMap((r) => (r.id ? [r.id] : [])))) {
      // 削除された秘密値などで読めないときは、送信する側で理由を示す
      const token = await openSecret(this.access(), this.row.projectId, id).catch((err: unknown) => { if (err instanceof AppError) return undefined; throw err })
      if (token) tokens.push(token)
    }
    const calendar = CALENDAR_FNS.some((f) => JSON.stringify(this.def.steps).includes(`"fn":"${f}"`)) ? await this.calendar() : null
    const variables = await this.tx.select().from(runVariable).where(eq(runVariable.attemptId, this.row.id))
    const scope: Scope = {
      columns: this.def.columns, values: this.values, shared, env, secrets,
      run: { ...builtins(this.row), ...Object.fromEntries(variables.map((v) => [v.name, { value: v.value as Value, sensitive: v.sensitive }])) },
      days: this.row.businessDays ?? undefined, calendar,
      outputs: Object.fromEntries(this.steps.filter((s) => s.status === 'COMPLETED' && s.output !== null).map((s) => [s.stepPath, s.output])),
    }
    this.scopeCache = { scope, mask: masker([...secrets.values(), ...tokens, ...sensitiveValues(this.def, scope)]) }
    return this.scopeCache
  }

  private readShared(scope: Scope) {
    return (path: string) => sharedRows(path, scope)
  }
  /** 条件を判定する。工程自身の出力も使える */
  async judge(step: StepRow, rule: Rule, output: unknown): Promise<Outcome> {
    return evaluateRule(rule, await this.resolverWith(step, output), this.readShared((await this.scope()).scope))
  }

  private async calendar() {
    const [env] = await this.tx.select({ id: environment.calendarId }).from(environment).where(eq(environment.id, this.environmentId))
    return env?.id ? loadCalendar(this.tx, env.id) : null
  }

  /** 参照を値にする。伏せ字にして保存した出力は、元の値として使わせない */
  async resolver(): Promise<(b: Binding) => Resolved> {
    const { scope } = await this.scope()
    const resolve = (b: Binding): Resolved => {
      if (b.from === 'calc') return calculated(b, resolve, scope)
      const r = resolveBinding(b, scope)
      const masked = r.state === 'ok' && b.from === 'ref' && b.path.startsWith('steps.') && 'v' in r.value && JSON.stringify(r.value.v).includes(MASK)
      if (r.state === 'missing' && b.from === 'ref' && this.steps.some((s) => s.status === 'SKIPPED' && b.path.startsWith(`steps.${s.stepPath}.`))) return { state: 'missing', message: `${b.path} の工程は、分岐で対象外になりました` }
      return masked ? { state: 'missing', message: `${b.path} は機密の値を含むため、後の工程では使えません` } : r
    }
    return resolve
  }

  /** その工程自身の出力も参照できるようにする。自分の出力はまだ伏せていない。後の工程からの参照だけを制限する */
  async resolverWith(step: StepRow, output: unknown): Promise<(b: Binding) => Resolved> {
    const { scope } = await this.scope()
    const base = await this.resolver()
    const own = { ...scope, outputs: { ...scope.outputs, ...(output !== undefined && { [step.stepPath]: output }) } }
    const resolve = (b: Binding): Resolved => (b.from === 'calc' ? calculated(b, resolve, scope) : b.from === 'ref' && b.path.startsWith(`steps.${step.stepPath}.`) ? resolveBinding(b, own) : base(b))
    return resolve
  }

  /** 状態を変えずに、理由と次に確認する時刻だけを記録する */
  async postpone(step: StepRow, reason: string, after: number | undefined, patch: { observedBusinessDate?: string | null } = {}): Promise<void> {
    await this.tx.update(stepExecution).set({ ...patch, reason, nextCheckAt: after === undefined ? null : seconds(after) }).where(eq(stepExecution.id, step.id))
    if (after !== undefined) await this.settings.enqueue(this.tx, [step.id], after)
    if (step.reason !== reason) await notify(this.tx, this.row.projectId)
  }

  async mask<T>(v: T): Promise<T> {
    try {
      return (await this.scope()).mask(v)
    } catch (err) {
      // 鍵の設定が失われても、工程を終わらせられるようにする
      if (err instanceof AppError) return maskAll(v)
      throw err
    }
  }

  async change(step: StepRow, event: StepEvent, patch: Patch = {}): Promise<void> {
    const before = step.status
    const next = transition({ status: step.status, sideEffect: step.sideEffect, outcomeUncertain: step.outcomeUncertain }, event)
    const ended = ['COMPLETED', 'ERROR', 'CANCELLED', 'SKIPPED'].includes(next.status)
    const now = new Date()
    Object.assign(step, {
      // 業務日付を確かめてから送る工程は、接続先の空きとは別に起こす
      reason: null, nextCheckAt: next.status === 'READY' && gated(step) ? seconds(60) : null, ...patch, status: next.status, outcomeUncertain: next.outcomeUncertain, version: step.version + 1,
      startedAt: step.startedAt ?? (next.status === 'BLOCKED' || next.status === 'READY' ? null : now), finishedAt: ended ? now : null,
    })
    const { id: _, projectId: _p, attemptId: _a, ...set } = step
    await this.tx.update(stepExecution).set(set).where(eq(stepExecution.id, step.id))
    if (step.status === 'READY' && gated(step)) this.due.add(step.id)
    if (step.endpointId && (inFlight(before) !== inFlight(step.status) || before === 'READY' || step.status === 'READY')) this.touched.add(step.endpointId)
  }

  /** 送る前に続けられないと分かった工程を、エラーにする */
  async fail(step: StepRow, message: string): Promise<void> {
    await this.change(step, { type: 'failedLocally' }, { error: { message: await this.mask(message) }, verdict: 'ERROR' })
  }

  /** 工程を完了させ、検証する。検証は伏せ字にする前の出力で行い、保存する値は伏せ字にする */
  async complete(step: StepRow, event: StepEvent, output: unknown, judged?: Verdict): Promise<void> {
    const { scope, mask } = await this.scope()
    const def = this.definition(step)
    if (output !== undefined) scope.outputs = { ...scope.outputs, [step.stepPath]: output }
    const checks = def.assertions.filter((a) => a.enabled)
    const verdicts: Verdict[] = []
    if (checks.length > 0) {
      const resolve = await this.resolverWith(step, output)
      await this.tx.insert(assertionResult).values(checks.map((a) => {
        const r = evaluateRule(a.rule, resolve, this.readShared(scope))
        verdicts.push(r.verdict)
        const { reason, expected, actual } = mask({ reason: r.reason, expected: r.expected, actual: r.actual })
        return { stepExecutionId: step.id, name: a.name, rule: a.rule, expected, actual, verdict: r.verdict, reason, engineVersion: ENGINE_VERSION }
      }))
    }
    const saved = output === undefined ? null : limit(mask(output))
    // 枝の名前は定義の一部で、後続を選ぶのに使う。機密の値と同じ文字でも伏せない
    if (def.kind === 'branch') (saved as { branch: string }).branch = (output as { branch: string }).branch
    if (saved !== null) scope.outputs = { ...scope.outputs, [step.stepPath]: saved }
    await this.change(step, event, { output: saved, error: null, verdict: judged ?? (checks.length === 0 ? 'SKIP' : aggregateVerdict(verdicts)) })
  }

  private async runLocally(step: StepRow): Promise<void> {
    const def = this.definition(step)
    if (def.kind === 'set_variable') {
      const { scope } = await this.scope()
      const resolve = await this.resolver()
      const rows: (typeof runVariable.$inferInsert)[] = []
      for (const v of def.set) {
        const r = resolve(v.value)
        if (r.state !== 'ok') return this.fail(step, `${v.name}: ${r.state === 'missing' ? r.message : '値が決まりません'}`)
        if (r.sensitive) return this.fail(step, `${v.name}: 機密の値は変数に入れられません。使う工程で直接参照してください`)
        scope.run = { ...scope.run, [v.name]: { value: r.value, sensitive: false } }
        rows.push({ attemptId: this.row.id, name: v.name, value: r.value, sourceStepId: step.id })
      }
      // 途中で失敗したときに一部だけ残ると、やり直せなくなる
      if (rows.length > 0) await this.tx.insert(runVariable).values(rows)
    }
    if (def.kind === 'wait' || def.kind === 'manual') return openWait(this.tx, this, step, def)
    if (def.kind === 'branch') {
      const resolve = await this.resolver()
      for (const c of def.cases) {
        const r = evaluateRule(c.when, resolve, this.readShared((await this.scope()).scope))
        if (r.verdict !== 'PASS' && r.verdict !== 'FAIL') return this.fail(step, `枝「${c.branch}」の条件を判定できません: ${r.reason}`)
        if (r.verdict === 'PASS') return this.complete(step, { type: 'finishedLocally' }, { branch: c.branch, reason: r.reason })
      }
      return this.complete(step, { type: 'finishedLocally' }, { branch: def.otherwise, reason: 'どの条件にも当てはまりませんでした' })
    }
    if (def.kind === 'procedure') {
      // 共通手順の中で設定した変数だけを、外から使えるようにする
      const { scope } = await this.scope()
      const prefix = `${def.key}/`
      const own = Object.entries(scope.run ?? {}).filter(([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))
      return this.complete(step, { type: 'finishedLocally' }, Object.fromEntries(own.map(([name, { value }]) => [name.slice(prefix.length), toJson(value)])))
    }
    await this.complete(step, { type: 'finishedLocally' }, undefined)
  }

  private stateOf() {
    return (key: string) => {
      const s = this.steps.find((x) => x.stepPath === key)!
      return { status: s.status, branch: s.kind === 'branch' ? (s.output as { branch?: string } | null)?.branch : undefined }
    }
  }

  /** 前の工程が終わった工程を起動する。自システム内で終わる工程は、その場で最後まで進める */
  private async advance(): Promise<void> {
    const stateOf = this.stateOf()
    for (let moved = this.row.intent === 'RUN'; moved; ) {
      moved = false
      for (const s of this.steps) {
        if (s.status === 'BLOCKED') {
          const next = decide(this.edges.get(s.stepPath)!, stateOf)
          if (!next) continue
          await this.change(s, next === 'start' ? { type: 'dependenciesMet' } : { type: 'branchNotTaken' }, next === 'start' ? {} : { reason: '選ばれなかった枝のため、対象外です', verdict: 'SKIP' })
          moved = true
        }
        if (s.status === 'READY' && s.kind !== 'operation') {
          await this.runLocally(s)
          moved = true
        }
      }
    }
  }

  /** 中断の間に終わった工程があり、再開の後に、まだ進め直していない */
  isBehind(): boolean {
    if (this.row.intent !== 'RUN' || this.row.finishedAt) return false
    const stateOf = this.stateOf()
    return deriveAttemptStatus('RUN', this.steps.map((s) => s.status)) !== this.row.status || this.steps.some((s) => s.status === 'BLOCKED' && decide(this.edges.get(s.stepPath)!, stateOf))
  }

  /** 工程を変更した後に必ず呼ぶ。後続の起動、試行の状態と判定、空いた接続先の割り当てを行う */
  async commit(): Promise<void> {
    await this.advance()
    if (this.row.intent === 'CANCEL') {
      for (const s of this.steps) if (['BLOCKED', 'READY', 'WAITING', 'RECONCILE'].includes(s.status)) await this.change(s, { type: 'cancel' }, { reason: '利用者が取り消しました' })
    }
    const status = deriveAttemptStatus(this.row.intent, this.steps.map((s) => s.status))
    const finished = status === 'COMPLETED' || status === 'ERROR' || status === 'CANCELLED'
    const verdict = finished ? attemptVerdict(this.steps.map((s) => s.verdict), status === 'COMPLETED') : 'PENDING'
    await this.tx.update(executionAttempt).set({
      status, verdict, intent: this.row.intent, restoredAt: this.row.restoredAt, finishedAt: finished ? new Date() : null, version: sql`${executionAttempt.version} + 1`,
      startedAt: this.row.startedAt ?? (this.steps.some((s) => s.startedAt) ? new Date() : null),
    }).where(eq(executionAttempt.id, this.row.id))
    // 工程のやり直しを始めたら、前の結果を「いまの結果」と数えない
    if (!finished && this.row.finishedAt) await this.tx.execute(sql`update execution set latest_verdict = 'PENDING', version = version + 1 where id = ${this.row.executionId}`)
    if (finished) {
      await this.tx.execute(sql`update execution set latest_verdict = ${verdict}, first_verdict = case when first_verdict = 'PENDING' then ${verdict}::verdict else first_verdict end, first_judged_at = case when first_verdict = 'PENDING' and ${verdict}::verdict <> 'PENDING' then now() else first_judged_at end, version = version + 1 where id = ${this.row.executionId}`)
    }
    if (this.due.size > 0) await rouse(this.tx, this.settings, sql`s.id = any(${sql.param([...this.due])}::uuid[]) and ${held}`)
    this.due.clear()
    if (this.planId && this.touched.size > 0) for (const id of await planEndpoints(this.tx, this.planId)) this.touched.add(id)
    for (const id of this.touched) await wake(this.tx, this.settings, id)
    this.touched.clear()
    await notify(this.tx, this.row.projectId)
  }
}

/** 環境の業務日付を確かめるまで、送ってはいけない工程 */
export const gated = (s: Pick<StepRow, 'kind' | 'expectedBusinessDate' | 'observedBusinessDate'>): boolean => s.kind === 'operation' && !!s.expectedBusinessDate && s.observedBusinessDate !== s.expectedBusinessDate

const inFlight = (s: StepStatus): boolean => s === 'SUBMITTING' || s === 'RUNNING'

/** 検証が1件もなければ合否を決められないため、人の確認を求める */
export const attemptVerdict = (steps: readonly Verdict[], completed: boolean): Verdict => {
  const v = aggregateVerdict(steps)
  return completed && v === 'SKIP' ? 'REVIEW' : v
}

export const builtins = (a: Pick<AttemptRow, 'id' | 'createdAt'>): NonNullable<Scope['run']> => ({
  id: { value: { k: 'text', v: a.id.slice(0, 8) }, sensitive: false },
  date: { value: { k: 'date', v: todayInTokyo(a.createdAt) }, sensitive: false },
})

const calculated = (b: Extract<Binding, { from: 'calc' }>, resolve: (b: Binding) => Resolved, scope: Scope): Resolved => {
  const r = calculate(b, resolve, scope.calendar)
  return b.sensitive && r.state === 'ok' ? { ...r, sensitive: true } : r
}

/** 手順が使う機密の値と、機密の列の値 */
function sensitiveValues(def: Definition, scope: Scope): string[] {
  const columns = def.columns.filter((c: ColumnDef) => c.sensitive).map((c): Binding => ({ from: 'ref', path: `input.${c.key}` }))
  // 分岐と待機の条件も含める
  const rules = def.steps.flatMap((s) => [...rulesOf(s), ...s.assertions.map((a) => a.rule)])
  const used = [...def.steps.flatMap(valuesOf), ...rules.flatMap((r) => [...bindingsIn(r), ...calcsIn(r)])]
  // 明細の期待に使う共通データは、行を指定せずに参照する
  const tables = rules.flatMap(rulesIn).flatMap((r) => ('rows' in r && r.expected.from === 'shared' ? [sharedRows(r.expected.path, scope)] : []))
  const cells = tables.flatMap((t) => (typeof t === 'string' ? [] : t.rows.flatMap((r) => Object.values(r)))).flatMap(({ value, sensitive }) => (sensitive && 'v' in value && typeof value.v !== 'object' ? [String(value.v)] : []))
  return cells.concat([...columns, ...used].flatMap((b) => {
    const r = resolveBinding(b, scope)
    return r.state === 'ok' && r.sensitive && 'v' in r.value ? [typeof r.value.v === 'object' ? JSON.stringify(r.value.v) : String(r.value.v)] : []
  }))
}

/** 変数の値を、操作の出力と同じ形にする。桁の多い数値は、値が変わらないよう文字のまま渡す */
const toJson = (v: Value): unknown => (!('v' in v) ? null : v.k === 'number' && v.v.replace(/\D/g, '').length <= 15 ? Number(v.v) : v.v)

export function limit(output: unknown): unknown {
  const o = output as { rows?: unknown[]; rowCount?: number }
  if (!Array.isArray(o.rows)) return output
  let rows = o.rows.slice(0, MAX_ROWS)
  while (rows.length > 0 && Buffer.byteLength(JSON.stringify(rows)) > MAX_BYTES) rows = rows.slice(0, Math.floor(rows.length / 2))
  return rows.length < o.rows.length ? { ...o, rows, truncated: true } : output
}

/** 計画の上限まで、あといくつ動かせるか。lock は、別の接続先へ同時に送る処理と、数え終わるまで並ばせる */
export async function planSlots(tx: Tx, planId: string, lock: boolean): Promise<number> {
  // 計画の行は、実行を始める処理が先にロックする。行で並ばせると、互いに待ち合う
  const limit = async (): Promise<number | null> => (await tx.execute<{ n: number | null }>(sql`select max_concurrency as n from test_plan where id = ${planId}`)).rows[0]!.n
  if ((await limit()) === null) return Infinity
  if (lock) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`plan:${planId}`}, 0))`)
  const { rows } = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from step_execution f join execution_attempt a on a.id = f.attempt_id join run_batch b on b.id = a.batch_id where b.plan_id = ${planId} and f.status in ('SUBMITTING', 'RUNNING')`)
  return Math.max(0, (await limit() ?? Infinity) - rows[0]!.n)
}
/** 上限のある計画で、空きを待っている工程の接続先。1つが終わると、別の接続先の工程も動けるようになる */
async function planEndpoints(tx: Tx, planId: string): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select distinct s.endpoint_id as id from test_plan p join run_batch b on b.plan_id = p.id join execution_attempt a on a.batch_id = b.id and a.finished_at is null join step_execution s on s.attempt_id = a.id
    where p.id = ${planId} and p.max_concurrency is not null and s.status = 'READY' and s.endpoint_id is not null`)
  return rows.map((r) => r.id)
}

/** 計画の上限を変えた後に、空いた分を始める */
export async function wakePlan(tx: Tx, settings: Pick<Settings, 'enqueue'>, planId: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select distinct s.endpoint_id as id from run_batch b join execution_attempt a on a.batch_id = b.id and a.finished_at is null join step_execution s on s.attempt_id = a.id where b.plan_id = ${planId} and s.status = 'READY' and s.endpoint_id is not null`)
  for (const r of rows) await wake(tx, settings, r.id)
}

/**
 * 接続先の空きの数だけ、待っている工程を順番にWorkerへ渡す。
 * 接続先が受け付けられず間隔を空けている間は、ほかの工程も送らない。
 */
export async function wake(tx: Tx, settings: Pick<Settings, 'enqueue'>, endpointId: string): Promise<void> {
  // 上限のある計画の工程は、空きの数だけを候補にする。残りの枠は、ほかの計画の工程が使える
  const { rows: capped } = await tx.execute<{ id: string }>(sql`select p.id from test_plan p join system_endpoint e on e.project_id = p.project_id where e.id = ${endpointId} and p.max_concurrency is not null`)
  const skip: string[] = []
  for (const { id } of capped) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      select s.id from step_execution s join execution_attempt a on a.id = s.attempt_id join run_batch b on b.id = a.batch_id
      where s.endpoint_id = ${endpointId} and s.status = 'READY' and a.intent = 'RUN' and b.plan_id = ${id} and s.observed_business_date is not distinct from s.expected_business_date
      order by a.queue_no offset ${await planSlots(tx, id, false)}`)
    skip.push(...rows.map((r) => r.id))
  }
  const [endpoint] = await tx.select({ id: systemEndpoint.id, stateCheckedAt: systemEndpoint.stateCheckedAt }).from(systemEndpoint).where(eq(systemEndpoint.id, endpointId))
  const checks = endpoint ? await activeChecks(tx, endpoint) : 0
  const { rows } = await tx.execute<{ id: string }>(sql`
    select s.id from step_execution s join execution_attempt a on a.id = s.attempt_id
    where s.endpoint_id = ${endpointId} and s.status = 'READY' and a.intent = 'RUN'
      and s.observed_business_date is not distinct from s.expected_business_date
      and not exists (select 1 from step_execution d where d.endpoint_id = ${endpointId} and d.status = 'READY' and d.next_check_at > now() and d.observed_business_date is not distinct from d.expected_business_date)
      ${skip.length > 0 ? sql`and s.id <> all(${sql.param(skip)}::uuid[])` : sql``}
    order by a.queue_no
    limit greatest(0, (select e.max_concurrency from system_endpoint e where e.id = ${endpointId})
      - (select count(*) from step_execution f where f.endpoint_id = ${endpointId} and f.status in ('SUBMITTING', 'RUNNING'))
      - ${checks})`)
  await settings.enqueue(tx, rows.map((r) => r.id))
}

/** 人が入力した出力。"order.id" のような経路を入れ子にする */
export function nest(flat: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [path, value] of Object.entries(flat)) {
    const keys = path.split('.')
    let at = out
    for (const k of keys.slice(0, -1)) at = (Object.hasOwn(at, k) ? at[k] : (at[k] = {})) as Record<string, unknown>
    at[keys.at(-1)!] = value
  }
  return out
}
