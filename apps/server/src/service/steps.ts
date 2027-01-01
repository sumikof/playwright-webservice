import { ancestorsOf, type Binding, type Check, type Definition, edgesOf, expand, MAX_STEPS, type Procedure, RUN_BUILTINS, type Rule, type StepDef, UNARY_OPS } from '@pws/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { operation } from '../db/schema/index.js'
import { compilePattern } from '../verify/evaluate.js'
import { checkReference } from '../verify/scope.js'
import type { Queryable } from './context.js'
import type { Issue } from './errors.js'

export const checksIn = (rule: Rule): Check[] => ('op' in rule ? [rule] : 'not' in rule ? checksIn(rule.not) : ('all' in rule ? rule.all : rule.any).flatMap(checksIn))
export const bindingsIn = (rule: Rule): Binding[] => checksIn(rule).flatMap((c) => [c.actual, c.expected, c.to].filter((b) => b !== undefined))

/** 工程が使う条件式。検証と分岐で同じ形を使う */
export const rulesOf = (s: StepDef): Rule[] => [...s.assertions.filter((a) => a.enabled).map((a) => a.rule), ...(s.kind === 'branch' ? s.cases.map((c) => c.when) : [])]
/** 検証を除く、工程が使う値 */
export const valuesOf = (s: StepDef): Binding[] => [
  ...(s.kind === 'operation' || s.kind === 'procedure' ? Object.values(s.inputs) : s.kind === 'set_variable' ? s.set.map((v) => v.value) : []),
  ...(s.kind === 'branch' ? s.cases.flatMap((c) => bindingsIn(c.when)) : []),
]

/** 保存時の検査。環境によらず誤りと分かるものだけを拒否する。割当の不足などは実行前検査で示し、作りかけでも保存できる */
export async function checkSteps(db: Queryable, projectId: string, def: Definition, { kind, procedures }: { kind: 'integration' | 'scenario' | 'procedure'; procedures: ReadonlyMap<string, Procedure> }): Promise<Issue[]> {
  const issues: Issue[] = []
  const add = (path: string, message: string | undefined): void => void (message && issues.push({ path, message }))
  const operationIds = def.steps.flatMap((s) => (s.kind === 'operation' ? [s.operationId] : []))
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
    const check = (path: string, b: Binding, steps: ReadonlySet<string>): void => add(path, b.from === 'ref' ? checkReference(b.path, def, steps, variables) : undefined)
    const checkRule = (path: string, rule: Rule, steps: ReadonlySet<string>): void => {
      for (const b of bindingsIn(rule)) check(path, b, steps)
      for (const c of checksIn(rule)) {
        if (!UNARY_OPS.has(c.op) && !c.expected) add(path, '期待値を指定してください')
        if (c.op === 'between' && !c.to) add(path, '範囲の上限を指定してください')
        if (c.op === 'matches' && c.expected?.from === 'const' && c.expected.value.k === 'text') {
          const re = compilePattern(c.expected.value.v)
          if (typeof re === 'string') add(path, `正規表現が正しくありません: ${re}`)
        }
      }
    }
    if (step.kind === 'operation' || step.kind === 'procedure') {
      if (step.kind === 'operation' && !known.has(step.operationId)) add(`${at}.operationId`, '操作が見つかりません')
      for (const [field, b] of Object.entries(step.inputs)) check(`${at}.inputs.${field}`, b, before)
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
    if ((step.kind === 'branch' || step.kind === 'procedure') && step.assertions.length > 0) add(`${at}.assertions`, 'この種類の工程には検証を付けられません。「まとめて検証」を追加してください')
    // 検証では、その工程自身の出力も使える
    step.assertions.forEach((a, k) => checkRule(`${at}.assertions.${k}`, a.rule, new Set([...before, step.key])))
  })
  if (kind === 'integration' && def.steps.some((s) => s.day)) add('steps', '営業日は、業務シナリオでだけ指定できます')
  // 入力の不足は、作りかけでも保存できるよう実行前検査で示す
  for (const e of expand(def, procedures).issues) if (/自分自身|入れ子|を超えます/.test(e.message)) add(`steps.${index.get(e.key.split('/')[0]!) ?? 0}.procedureId`, e.message)
  if (def.steps.length > MAX_STEPS) add('steps', `工程は${MAX_STEPS}件までです`)
  return issues
}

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
