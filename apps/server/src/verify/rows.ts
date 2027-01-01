import type { Binding, Check, RowColumn, RowsRule } from '@pws/shared'
import { formatDecimal, normalize, parseDecimal } from './decimal.js'
import { fromJson, type Resolved, type Value } from './scope.js'

export type Cell = { value: Value; sensitive: boolean }
export type Row = Record<string, Cell>

export interface RowsResult {
  ok: boolean
  /** 判定できない理由 */
  error?: string
  missing: Record<string, unknown>[]
  extra: Record<string, unknown>[]
  different: { row: string; column: string; expected: unknown; actual: unknown }[]
  counts: { expected: number; actual: number; missing: number; extra: number; different: number }
}
type Compare = (check: Check, resolve: (b: Binding) => Resolved) => { verdict: 'PASS' | 'FAIL' | 'ERROR' | 'SKIP'; reason: string }

/** 保存・表示する差の上限。件数は全体を数える */
const SHOWN = 100
const A: Binding = { from: 'ref', path: 'a' }
const E: Binding = { from: 'ref', path: 'e' }

export function compareRows(rule: RowsRule, actual: readonly unknown[], expected: readonly Row[], compare: Compare, show: (c: Cell) => unknown): RowsResult {
  const out: RowsResult = { ok: false, missing: [], extra: [], different: [], counts: { expected: expected.length, actual: actual.length, missing: 0, extra: 0, different: 0 } }
  const keys = rule.ordered ? [] : rule.columns.filter((c) => c.key)
  // 期待の列が機密なら、実測の同じ列も見せない
  const secret = new Map(rule.columns.map((c) => [c.expected, expected.some((r) => r[c.expected]?.sensitive)]))
  const rows: Row[] = []
  for (const [i, r] of actual.entries()) {
    if (typeof r !== 'object' || r === null) return { ...out, error: `実測の${i + 1}行目が、列を持つ行ではありません` }
    const row: Row = {}
    for (const c of rule.columns) {
      if (!Object.hasOwn(r, c.actual)) return { ...out, error: `実測の${i + 1}行目に、列 ${c.actual} がありません` }
      row[c.actual] = { value: fromJson((r as Record<string, unknown>)[c.actual]), sensitive: secret.get(c.expected)! }
    }
    rows.push(row)
  }
  const view = (r: Row, side: 'actual' | 'expected'): Record<string, unknown> => Object.fromEntries(rule.columns.flatMap((c) => { const v = r[c[side]]; return v ? [[c[side], show(v)]] : [] }))

  const pairs: [Row, Row | undefined, number][] = []
  const rest = new Set(rows)
  if (rule.ordered) expected.forEach((e, i) => { pairs.push([e, rows[i], i]); if (rows[i]) rest.delete(rows[i]) })
  else {
    const unusable = expected.findIndex((e) => keys.some((c) => ['unset', 'invalid', 'json', undefined].includes(e[c.expected]?.value.k)))
    if (unusable >= 0) return { ...out, error: `期待の${unusable + 1}行目に、行を対応付ける列の値がありません` }
    // 期待の型にそろえて対応付ける。数値なら 10 と 10.0、001 と 1 を同じとみなす
    const types = keys.map((c) => c.options?.as ?? expected.map((e) => e[c.expected]!.value.k).find((k) => k !== 'null') ?? 'text')
    const keyOf = (r: Row, side: 'actual' | 'expected'): string => JSON.stringify(keys.map((c, i) => canonical(r[c[side]]!.value, types[i]!, c)))
    const index = Map.groupBy(rows, (r) => keyOf(r, 'actual'))
    expected.forEach((e, i) => {
      const found = index.get(keyOf(e, 'expected'))?.shift()
      pairs.push([e, found, i])
      if (found) rest.delete(found)
    })
  }
  for (const [e, a, i] of pairs) {
    if (!a) { out.counts.missing++; if (out.missing.length < SHOWN) out.missing.push(view(e, 'expected')); continue }
    const row = rule.ordered ? `${i + 1}行目` : keys.map((c) => `${c.expected}=${String(show(e[c.expected]!))}`).join('、')
    for (const c of rule.columns) {
      const [x, y] = [a[c.actual]!, e[c.expected]]
      if (c.key && !rule.ordered) continue
      if (!y) return { ...out, error: `期待に、列 ${c.expected} がありません` }
      const r = compare({ op: 'eq', actual: A, expected: E, options: c.options }, (b) => ({ state: 'ok', ...(b === A ? x : y) }))
      if (r.verdict === 'ERROR') return { ...out, error: `${row} の ${c.expected}: ${r.reason}` }
      if (r.verdict !== 'FAIL') continue
      out.counts.different++
      if (out.different.length < SHOWN) out.different.push({ row, column: c.expected, expected: show(y), actual: show(x) })
    }
  }
  out.counts.extra = rest.size
  out.extra = [...rest].slice(0, SHOWN).map((r) => view(r, 'actual'))
  return { ...out, ok: out.counts.missing === 0 && out.counts.different === 0 && (!!rule.allowExtra || rest.size === 0) }
}

function canonical(v: Value, type: string, c: RowColumn): unknown {
  if (v.k === 'null') return null
  let s = 'v' in v ? String(v.v) : ''
  if (c.options?.nfkc) s = s.normalize('NFKC')
  if (c.options?.trim) s = s.trim()
  if (type !== 'number') return type === 'date' ? s.replace(/^(\d{4}-\d{2}-\d{2})[T ].*$/, '$1') : s
  const d = parseDecimal(s.trim())
  return d ? { n: formatDecimal(normalize(d)) } : s
}
