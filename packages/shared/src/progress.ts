import { type CoverageSummary, type Outcome, outcomeOf, type Ratio } from './coverage.js'
import type { Verdict } from './execution-state.js'

/** 計画の対象1件。何度実行しても1件と数える */
export interface ProgressItem {
  latest: Verdict; /** 最初に出た自動の判定。手動判定では変わらない */ first: Verdict; manual: boolean; /** いまの固定の前の内容に対する結果 */ stale: boolean; attempts: number
  /** 実行中・待機中 */ running: boolean
  assignee: string | null; spec: string
  plannedOn: string | null; /** 最初に判定が出た日 */ judgedOn: string | null
}
export interface Totals {
  total: number; cases: Omit<CoverageSummary['cases'], 'stale'>; running: number; attempts: number; manual: number; /** 内容を固定し直した後に、まだ実行していない件数。cases では none に含む */ stale: number
  /** 合否の出たケース／対象 */ executed: Ratio
  /** 最新が合格／合否の出たケース（手動判定を反映） */ passed: Ratio
  /** 初回が合格／初回に合否の出たケース（自動の判定） */ firstPassed: Ratio
  /** 予定の日を過ぎても、まだ判定の出ていない件数 */ late: number
  unassigned: number; unplanned: number
}
export interface ProgressDay { day: string; planned: number; actual: number; plannedTotal: number; actualTotal: number }
export interface Progress { totals: Totals; assignees: (Totals & { key: string | null })[]; specs: (Totals & { key: string })[]; days: ProgressDay[] }

const judged = (v: Verdict): boolean => v === 'PASS' || v === 'FAIL' || v === 'ERROR'

export function totalsOf(items: readonly ProgressItem[], today: string): Totals {
  const cases: Record<Outcome, number> = { pass: 0, fail: 0, review: 0, skip: 0, none: 0, stale: 0 }
  const t = { running: 0, attempts: 0, manual: 0, stale: 0, late: 0, unassigned: 0, unplanned: 0 }
  const first = { n: 0, of: 0 }
  for (const i of items) {
    const shown = outcomeOf(i)
    if (shown === 'stale') t.stale++
    const o = shown === 'stale' ? 'none' : shown
    cases[o]++
    t.attempts += i.attempts
    if (i.running) t.running++
    if (i.manual && (o === 'pass' || o === 'fail')) t.manual++
    if (judged(i.first)) { first.of++; if (i.first === 'PASS') first.n++ }
    if (i.plannedOn !== null && i.plannedOn < today && i.judgedOn === null) t.late++
    if (i.assignee === null) t.unassigned++
    if (i.plannedOn === null) t.unplanned++
  }
  const { stale: _, ...rest } = cases
  const done = cases.pass + cases.fail
  return { ...t, total: items.length, cases: rest, executed: { n: done, of: items.length }, passed: { n: cases.pass, of: done }, firstPassed: first }
}

/** 予定と実績。実績は最初に判定が出た日に1回だけ数えるため、やり直しても増えない */
export function daysOf(items: readonly Pick<ProgressItem, 'plannedOn' | 'judgedOn'>[]): ProgressDay[] {
  const days = new Map<string, { planned: number; actual: number }>()
  const add = (day: string | null, key: 'planned' | 'actual'): void => { if (day) { const d = days.get(day) ?? { planned: 0, actual: 0 }; d[key]++; days.set(day, d) } }
  for (const i of items) { add(i.plannedOn, 'planned'); add(i.judgedOn, 'actual') }
  let [plannedTotal, actualTotal] = [0, 0]
  return [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, d]) => ({ day, ...d, plannedTotal: (plannedTotal += d.planned), actualTotal: (actualTotal += d.actual) }))
}

export function summarizeProgress(items: readonly ProgressItem[], today: string): Progress {
  return {
    totals: totalsOf(items, today), days: daysOf(items),
    assignees: [...Map.groupBy(items, (i) => i.assignee)].map(([key, list]) => ({ key, ...totalsOf(list, today) })),
    specs: [...Map.groupBy(items, (i) => i.spec)].map(([key, list]) => ({ key, ...totalsOf(list, today) })),
  }
}

/** 件数ができるだけ揃うように、順番を保って日に割り振る */
export const spreadOver = <T>(items: readonly T[], days: readonly string[]): [T, string][] => items.map((x, i) => [x, days[Math.floor((i * days.length) / items.length)]!])
