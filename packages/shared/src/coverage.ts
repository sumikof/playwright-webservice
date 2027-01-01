import type { Verdict } from './execution-state.js'

/**
 * 網羅性の集計。率は「分子と分母の件数」で返し、割り算は表示のときに行う。
 * 何度実行しても、1つのケースは最新の結果だけを1件と数える。
 */
export type Outcome = 'pass' | 'fail' | 'review' | 'skip' | 'stale' | 'none'
export interface CoverageCase { id: string; latest: Verdict; /** 編集前の内容に対する結果 */ stale: boolean; manual: boolean; /** 計画に含まれず、件数には数えない */ outside?: boolean | undefined }
export interface CoverageCondition { id: string; /** 分母から除く理由 */ excluded: string | null; caseIds: readonly string[] }
export type ConditionState = 'excluded' | 'undesigned' | 'failed' | 'review' | 'open' | 'verified'
export interface Ratio { n: number; of: number }
export interface CoverageSummary {
  /** ケースのある観点／対象の観点 */ designed: Ratio
  /** 合否の出たケース／対象のケース */ executed: Ratio
  /** 合格したケース／合否の出たケース */ passed: Ratio
  /** 結び付けたケースがすべて合格した観点／対象の観点 */ verified: Ratio
  excluded: number
  conditions: Record<ConditionState, number>
  cases: Record<Outcome, number>
  /** 合否のうち、手動で判定したもの */ manual: number
}

/** 編集前の内容に対する結果は、いまの内容を確かめたことにならない */
export const outcomeOf = ({ latest, stale }: Pick<CoverageCase, 'latest' | 'stale'>): Outcome =>
  latest === 'PENDING' ? 'none' : stale ? 'stale' : latest === 'PASS' ? 'pass' : latest === 'REVIEW' ? 'review' : latest === 'SKIP' ? 'skip' : 'fail'

export function conditionState({ excluded }: Pick<CoverageCondition, 'excluded'>, outcomes: readonly Outcome[]): ConditionState {
  if (excluded !== null) return 'excluded'
  if (outcomes.length === 0) return 'undesigned'
  if (outcomes.includes('fail')) return 'failed'
  if (outcomes.includes('review')) return 'review'
  return outcomes.every((o) => o === 'pass') ? 'verified' : 'open'
}

export function summarizeCoverage(conditions: readonly CoverageCondition[], cases: readonly CoverageCase[]): { summary: CoverageSummary; states: Map<string, ConditionState> } {
  const byId = new Map(cases.map((c) => [c.id, c]))
  const states = new Map<string, ConditionState>()
  const count: CoverageSummary['conditions'] = { excluded: 0, undesigned: 0, failed: 0, review: 0, open: 0, verified: 0 }
  const target = new Set<CoverageCase>()
  for (const c of conditions) {
    const own = c.caseIds.flatMap((id) => byId.get(id) ?? [])
    const state = conditionState(c, own.map(outcomeOf))
    states.set(c.id, state)
    count[state]++
    if (state !== 'excluded') for (const x of own) if (!x.outside) target.add(x)
  }
  const outcomes: CoverageSummary['cases'] = { pass: 0, fail: 0, review: 0, skip: 0, stale: 0, none: 0 }
  let manual = 0
  for (const c of target) {
    const o = outcomeOf(c)
    outcomes[o]++
    if (c.manual && (o === 'pass' || o === 'fail')) manual++
  }
  const inScope = conditions.length - count.excluded
  const judged = outcomes.pass + outcomes.fail
  return {
    states,
    summary: {
      designed: { n: inScope - count.undesigned, of: inScope }, executed: { n: judged, of: target.size }, passed: { n: outcomes.pass, of: judged }, verified: { n: count.verified, of: inScope },
      excluded: count.excluded, conditions: count, cases: outcomes, manual,
    },
  }
}

/** 割合。分母が0なら率を出さない。99.9% を 100% に見せないよう切り捨てる */
export const percent = ({ n, of }: Ratio): string => (of === 0 ? '—' : `${Math.floor((n * 1000) / of) / 10}%`)
