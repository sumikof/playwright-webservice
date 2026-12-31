import { type Binding, type Check, type Definition, RUN_BUILTINS, type Rule, UNARY_OPS } from '@pws/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { operation } from '../db/schema/index.js'
import { compilePattern } from '../verify/evaluate.js'
import { checkReference } from '../verify/scope.js'
import type { Queryable } from './context.js'
import type { Issue } from './errors.js'

export const checksIn = (rule: Rule): Check[] => ('op' in rule ? [rule] : 'not' in rule ? checksIn(rule.not) : ('all' in rule ? rule.all : rule.any).flatMap(checksIn))
export const bindingsIn = (rule: Rule): Binding[] => checksIn(rule).flatMap((c) => [c.actual, c.expected, c.to].filter((b) => b !== undefined))

/** 保存時の検査。環境によらず誤りと分かるものだけを拒否する。割当の不足などは実行前検査で示し、作りかけでも保存できる */
export async function checkSteps(db: Queryable, projectId: string, def: Definition): Promise<Issue[]> {
  const issues: Issue[] = []
  const add = (path: string, message: string | undefined): void => void (message && issues.push({ path, message }))
  const operationIds = def.steps.flatMap((s) => (s.kind === 'operation' ? [s.operationId] : []))
  const known = new Set(operationIds.length === 0 ? [] : (await db.select({ id: operation.id }).from(operation).where(and(eq(operation.projectId, projectId), inArray(operation.id, operationIds)))).map((o) => o.id))

  const before = new Set<string>()
  const variables = new Set(Object.keys(RUN_BUILTINS))
  def.steps.forEach((step, i) => {
    const at = `steps.${i}`
    if (before.has(step.key)) add(`${at}.key`, `参照名 ${step.key} が重複しています`)
    const check = (path: string, b: Binding, steps: ReadonlySet<string>): void => add(path, b.from === 'ref' ? checkReference(b.path, def, steps, variables) : undefined)
    if (step.kind === 'operation') {
      if (!known.has(step.operationId)) add(`${at}.operationId`, '操作が見つかりません')
      for (const [field, b] of Object.entries(step.inputs)) check(`${at}.inputs.${field}`, b, before)
    }
    if (step.kind === 'set_variable') {
      step.set.forEach((v, k) => {
        check(`${at}.set.${k}.value`, v.value, before)
        add(`${at}.set.${k}.name`, variables.has(v.name) ? `変数 ${v.name} はすでに使われています。変数は一度だけ設定できます` : undefined)
      })
      for (const v of step.set) variables.add(v.name)
    }
    // 検証では、その工程自身の出力も使える
    before.add(step.key)
    step.assertions.forEach((a, k) => {
      const path = `${at}.assertions.${k}`
      for (const b of bindingsIn(a.rule)) check(path, b, before)
      for (const c of checksIn(a.rule)) {
        if (!UNARY_OPS.has(c.op) && !c.expected) add(path, '期待値を指定してください')
        if (c.op === 'between' && !c.to) add(path, '範囲の上限を指定してください')
        if (c.op === 'matches' && c.expected?.from === 'const' && c.expected.value.k === 'text') {
          const re = compilePattern(c.expected.value.v)
          if (typeof re === 'string') add(path, `正規表現が正しくありません: ${re}`)
        }
      }
    })
  })
  return issues
}
