import { describe, expect, it } from 'vitest'
import { type CoverageCase, outcomeOf, percent, summarizeCoverage } from './coverage.js'

const c = (id: string, latest: CoverageCase['latest'], o: Partial<CoverageCase> = {}): CoverageCase => ({ id, latest, stale: false, manual: false, ...o })
const v = (id: string, caseIds: string[], excluded: string | null = null) => ({ id, caseIds, excluded })

describe('網羅性の集計', () => {
  it('未設計・未実行・失敗・検証済みを分け、対象外を分母から除いて数える', () => {
    const cases = [c('1', 'PASS'), c('2', 'FAIL', { manual: true }), c('3', 'PENDING'), c('4', 'PASS', { stale: true }), c('5', 'REVIEW'), c('6', 'SKIP'), c('7', 'PASS')]
    const { summary, states } = summarizeCoverage([v('ok', ['1']), v('ng', ['1', '2']), v('part', ['1', '3']), v('old', ['4']), v('ask', ['1', '5']), v('skip', ['1', '6']), v('no', []), v('out', ['7'], '別の計画で確かめる')], cases)
    expect(Object.fromEntries(states)).toEqual({ ok: 'verified', ng: 'failed', part: 'open', old: 'open', ask: 'review', skip: 'open', no: 'undesigned', out: 'excluded' })
    expect(summary).toMatchObject({
      designed: { n: 6, of: 7 }, verified: { n: 1, of: 7 }, excluded: 1,
      // 1つのケースは、いくつの観点に結び付けても1件
      executed: { n: 2, of: 6 }, passed: { n: 1, of: 2 }, cases: { pass: 1, fail: 1, review: 1, skip: 1, stale: 1, none: 1 }, manual: 1,
    })
  })
  it('計画に含まれないケースは件数に数えず、観点を検証済みにしない', () => {
    const { summary, states } = summarizeCoverage([v('a', ['1', '2'])], [c('1', 'PASS'), c('2', 'PENDING', { outside: true })])
    expect(states.get('a')).toBe('open')
    expect(summary).toMatchObject({ verified: { n: 0, of: 1 }, executed: { n: 1, of: 1 } })
  })
  it('実行できなかったケースは合格率を下げ、判定を待つものは率に入れない', () => {
    expect((['ERROR', 'FAIL', 'PASS', 'REVIEW', 'SKIP', 'PENDING'] as const).map((latest) => outcomeOf({ latest, stale: false }))).toEqual(['fail', 'fail', 'pass', 'review', 'skip', 'none'])
  })
  it('割合は切り捨て、分母がなければ出さない', () => {
    expect([percent({ n: 9999, of: 10_000 }), percent({ n: 1, of: 3 }), percent({ n: 3, of: 3 }), percent({ n: 0, of: 0 })]).toEqual(['99.9%', '33.3%', '100%', '—'])
  })
})
