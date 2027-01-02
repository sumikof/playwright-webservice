import { ancestorsOf, type Binding, CALC_ARGS, type Check, type Definition, edgesOf, expand, mapRule, mapRuleValues, MAX_STEPS, type Procedure, REGISTERED, RUN_BUILTINS, type Rule, type StepDef, UNARY_OPS, type WaitCheck, waitChecks, type WaitRule } from '@pws/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { operation } from '../db/schema/index.js'
import { compilePattern } from '../verify/evaluate.js'
import { checkReference } from '../verify/scope.js'
import type { Queryable } from './context.js'
import type { Issue } from './errors.js'

/** 組合せを分けた、1つずつの条件 */
export const rulesIn = (rule: Rule): Rule[] => ('not' in rule ? rulesIn(rule.not) : 'all' in rule ? rule.all.flatMap(rulesIn) : 'any' in rule ? rule.any.flatMap(rulesIn) : 'each' in rule ? [rule, ...rulesIn(rule.rule)] : [rule])
export const checksIn = (rule: Rule): Check[] => rulesIn(rule).filter((r) => 'op' in r)
/** 計算の中も含む、固定値と参照。行の値(row.<列>)は除く */
export const bindingsIn = (rule: Rule): Binding[] => { const out: Binding[] = []; mapRule(rule, (b) => { out.push(b); return b }); return out }
/** 計算のまとまり */
export const calcsIn = (rule: Rule): Binding[] => { const out: Binding[] = []; mapRuleValues(rule, (b) => { if (b.from === 'calc') out.push(b); return b }); return out }

const waitsIn = (s: StepDef): WaitCheck[] => (s.kind === 'wait' ? waitChecks(s.condition) : [])
/** 工程が使う条件式。検証・分岐・待機で同じ形を使う */
export const rulesOf = (s: StepDef): Rule[] => [...s.assertions.filter((a) => a.enabled).map((a) => a.rule), ...(s.kind === 'branch' ? s.cases.map((c) => c.when) : []), ...waitsIn(s).flatMap((c) => (c.kind === 'query' ? [c.until] : []))]
/** 工程が呼ぶ操作と、送る値 */
export const callsOf = (s: StepDef): { operationId: string; inputs: Record<string, Binding>; queryOnly: boolean }[] => [
  ...(s.kind === 'operation' ? [{ operationId: s.operationId, inputs: s.inputs, queryOnly: false }] : []),
  ...waitsIn(s).flatMap((c) => (c.kind === 'query' ? [{ operationId: c.operationId, inputs: c.inputs, queryOnly: true }] : [])),
]
export const operationsIn = (def: Definition): string[] => [...new Set(def.steps.flatMap(callsOf).map((c) => c.operationId))]
/** 検証を除く、工程が使う値 */
export const valuesOf = (s: StepDef): Binding[] => [
  ...(s.kind === 'operation' || s.kind === 'procedure' ? Object.values(s.inputs) : s.kind === 'set_variable' ? s.set.map((v) => v.value) : []),
  ...(s.kind === 'branch' ? s.cases.flatMap((c) => bindingsIn(c.when)) : []),
  ...waitsIn(s).flatMap((c) => (c.kind === 'query' ? [...Object.values(c.inputs), ...bindingsIn(c.until)] : c.kind === 'signal' ? [c.key] : [])),
]

/** 保存時の検査。環境によらず誤りと分かるものだけを拒否する。割当の不足などは実行前検査で示し、作りかけでも保存できる */
export async function checkSteps(db: Queryable, projectId: string, def: Definition, { kind, procedures }: { kind: 'integration' | 'scenario' | 'procedure'; procedures: ReadonlyMap<string, Procedure> }): Promise<Issue[]> {
  const issues: Issue[] = []
  const add = (path: string, message: string | undefined): void => void (message && issues.push({ path, message }))
  const operationIds = operationsIn(def)
  const known = new Set(operationIds.length === 0 ? [] : (await db.select({ id: operation.id }).from(operation).where(and(eq(operation.projectId, projectId), inArray(operation.id, operationIds)))).map((o) => o.id))

  const index = new Map<string, number>()
  def.steps.forEach((s, i) => {
    if (index.has(s.key)) add(`steps.${i}.key`, `参照名 ${s.key} が重複しています`)
    index.set(s.key, i)
  })
  if (issues.length > 0) return issues
  checkGraph(def, index, add)
  // つながりが誤っていると、先に終わる工程を決められない
  if (issues.length > 0) return issues

  const { ancestors } = ancestorsOf(def.steps)
  const setters = new Map<string, string>()
  def.steps.forEach((s, i) => s.kind === 'set_variable' && s.set.forEach((v, k) => {
    if (setters.has(v.name) || Object.hasOwn(RUN_BUILTINS, v.name)) add(`steps.${i}.set.${k}.name`, `変数 ${v.name} はすでに使われています。変数は一度だけ設定できます`)
    else setters.set(v.name, s.key)
  }))

  def.steps.forEach((step, i) => {
    const at = `steps.${i}`
    const before = ancestors.get(step.key)!
    const variables = new Set([...Object.keys(RUN_BUILTINS), ...[...setters].filter(([, by]) => before.has(by)).map(([name]) => name)])
    const check = (path: string, b: Binding, steps: ReadonlySet<string>): void => {
      if (b.from === 'calc') {
        checkArgs(path, b)
        for (const a of b.args) check(path, a, steps)
      } else add(path, b.from === 'ref' ? checkReference(b.path, def, steps, variables) : undefined)
    }
    const checkArgs = (path: string, b: Binding): void => {
      if (b.from !== 'calc') return
      const n = CALC_ARGS[b.fn]
      if (n === undefined ? b.args.length === 0 : b.args.length !== n) add(path, '計算に使う値の数が正しくありません')
      for (const a of b.args) checkArgs(path, a)
    }
    const checkRule = (path: string, rule: Rule, steps: ReadonlySet<string>): void => {
      for (const b of bindingsIn(rule)) check(path, b, steps)
      for (const b of calcsIn(rule)) checkArgs(path, b)
      for (const r of rulesIn(rule)) add(path, ruleProblem(r))
      for (const c of checksIn(rule)) {
        if (c.op !== 'in' && !UNARY_OPS.has(c.op) && !c.expected) add(path, '期待値を指定してください')
        if (c.op === 'between' && !c.to) add(path, '範囲の上限を指定してください')
        if (c.op === 'matches' && c.expected?.from === 'const' && c.expected.value.k === 'text') {
          const re = compilePattern(c.expected.value.v)
          if (typeof re === 'string') add(path, `正規表現が正しくありません: ${re}`)
        }
      }
    }
    for (const call of callsOf(step)) {
      if (!known.has(call.operationId)) add(`${at}.operationId`, '操作が見つかりません')
      for (const [field, b] of Object.entries(call.inputs)) check(`${at}.inputs.${field}`, b, before)
    }
    if (step.kind === 'procedure') for (const [field, b] of Object.entries(step.inputs)) check(`${at}.inputs.${field}`, b, before)
    if (step.kind === 'wait') {
      if (waitDepth(step.condition) > 2) add(`${at}.condition`, '条件の入れ子は2段までです')
      if (waitChecks(step.condition).length === 0) add(`${at}.condition`, '待つ条件を追加してください')
      for (const c of waitChecks(step.condition)) {
        if (c.kind === 'signal') check(`${at}.condition`, c.key, before)
        // 条件では、その照会の結果を自分の工程名で参照する
        if (c.kind === 'query') checkRule(`${at}.condition`, c.until, new Set([...before, step.key]))
      }
    }
    if (step.kind === 'set_variable') {
      // 同じ工程の中では、上の行で設定した値を使える
      step.set.forEach((v, k) => { check(`${at}.set.${k}.value`, v.value, before); variables.add(v.name) })
    }
    if (step.kind === 'branch') step.cases.forEach((c, k) => checkRule(`${at}.cases.${k}`, c.when, before))
    if (step.kind === 'procedure') {
      const columns = procedures.get(step.procedureId)?.definition.columns
      if (!columns) add(`${at}.procedureId`, '共通手順が見つかりません')
      else for (const field of Object.keys(step.inputs)) if (!columns.some((c) => c.key === field)) add(`${at}.inputs.${field}`, `共通手順に入力 ${field} がありません`)
    }
    if ((step.kind === 'branch' || step.kind === 'procedure' || step.kind === 'manual') && step.assertions.length > 0) add(`${at}.assertions`, 'この種類の工程には検証を付けられません。「まとめて検証」を追加してください')
    // 検証では、その工程自身の出力も使える
    step.assertions.forEach((a, k) => checkRule(`${at}.assertions.${k}`, a.rule, new Set([...before, step.key])))
  })
  if (kind === 'integration' && def.steps.some((s) => s.day || s.kind === 'wait' || s.kind === 'manual')) add('steps', '営業日・待機・人の確認は、業務シナリオでだけ使えます')
  // 入力の不足は、作りかけでも保存できるよう実行前検査で示す
  for (const e of expand(def, procedures).issues) if (/自分自身|入れ子|を超えます|機密の入力/.test(e.message)) add(`steps.${index.get(e.key.split('/')[0]!) ?? 0}.procedureId`, e.message)
  if (def.steps.length > MAX_STEPS) add('steps', `工程は${MAX_STEPS}件までです`)
  return issues
}

/** 参照先によらない、条件そのものの誤り */
function ruleProblem(r: Rule): string | undefined {
  if ('op' in r) return r.op === 'in' && !r.list?.length ? '候補の値を追加してください' : undefined
  if ('set' in r) return r.list.length === 0 ? '期待する値を追加してください' : undefined
  if ('registered' in r) {
    const known = Object.hasOwn(REGISTERED, r.registered) ? REGISTERED[r.registered] : undefined
    const lacking = known?.args.find((a) => !Object.hasOwn(r.args, a.name))
    return !known ? `検証 ${r.registered} は登録されていません` : lacking ? `「${lacking.title}」を指定してください` : undefined
  }
  if (!('rows' in r)) return undefined
  if (r.columns.length === 0) return '比べる列を追加してください'
  if (!r.ordered && !r.columns.some((c) => c.key)) return '行を対応付ける列を選ぶか、「並び順で比べる」を選んでください'
  const twice = r.columns.find((c, i) => r.columns.findIndex((x) => x.expected === c.expected) !== i)
  if (twice) return `期待の列 ${twice.expected} が重複しています`
  if (r.expected.from !== 'table') return undefined
  if (r.expected.rows.length === 0) return '期待する行を追加してください'
  const names = r.columns.map((c) => c.expected)
  return r.expected.rows.some((row) => names.some((n) => !Object.hasOwn(row, n))) ? '期待する行に、値のない列があります' : undefined
}

const waitDepth = (r: WaitRule): number => ('all' in r ? 1 + Math.max(0, ...r.all.map(waitDepth)) : 'any' in r ? 1 + Math.max(0, ...r.any.map(waitDepth)) : 0)

function checkGraph(def: Definition, index: ReadonlyMap<string, number>, add: (path: string, message: string | undefined) => void): void {
  for (const [key, edges] of edgesOf(def.steps)) {
    const at = `steps.${index.get(key)}.after`
    const step = def.steps[index.get(key)!]!
    if (new Set(edges.map((e) => e.key)).size !== edges.length) add(at, '同じ工程が複数回指定されています')
    for (const e of edges) {
      const from = index.has(e.key) ? def.steps[index.get(e.key)!]! : undefined
      if (!from) add(at, `前の工程 ${e.key} がありません`)
      else if (e.branch && !(from.kind === 'branch' && [...from.cases.map((c) => c.branch), from.otherwise].includes(e.branch))) add(at, `「${from.name}」に枝 ${e.branch} がありません`)
      else if ((from.day ?? 0) > (step.day ?? 0)) add(`steps.${index.get(key)}.day`, `前の工程「${from.name}」より前の営業日は指定できません`)
    }
  }
  for (const s of def.steps) {
    if (s.kind !== 'branch') continue
    const names = [...s.cases.map((c) => c.branch), s.otherwise]
    if (new Set(names).size !== names.length) add(`steps.${index.get(s.key)}.cases`, '枝の名前が重複しています')
  }
  const { cycle } = ancestorsOf(def.steps)
  if (cycle.length > 0) add('steps', `工程の前後関係が循環しています（${cycle.map((k) => def.steps[index.get(k)!]!.name).join('、')}）`)
}
