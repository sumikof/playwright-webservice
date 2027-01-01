import { describe, expect, it } from 'vitest'
import { type ProgressItem, spreadOver, summarizeProgress } from './progress.js'

const item = (o: Partial<ProgressItem> = {}): ProgressItem => ({ latest: 'PENDING', first: 'PENDING', manual: false, stale: false, attempts: 0, running: false, assignee: 'a', spec: 's', plannedOn: '2026-10-02', judgedOn: null, ...o })

describe('計画の進捗', () => {
  it('初回と最新の成功率を分け、試行数を別に数え、やり直しで実績を増やさない', () => {
    const { totals, days } = summarizeProgress([
      item({ first: 'FAIL', latest: 'PASS', attempts: 3, judgedOn: '2026-10-01' }), item({ first: 'PASS', latest: 'PASS', attempts: 1, judgedOn: '2026-10-02' }),
      item({ first: 'FAIL', latest: 'PASS', manual: true, attempts: 1, judgedOn: '2026-10-02' }), item({ plannedOn: '2026-10-05' }),
    ], '2026-10-05')
    expect(totals).toMatchObject({ total: 4, executed: { n: 3, of: 4 }, passed: { n: 3, of: 3 }, firstPassed: { n: 1, of: 3 }, attempts: 5, manual: 1, late: 0 })
    expect(days).toEqual([
      { day: '2026-10-01', planned: 0, actual: 1, plannedTotal: 0, actualTotal: 1 }, { day: '2026-10-02', planned: 3, actual: 2, plannedTotal: 3, actualTotal: 3 }, { day: '2026-10-05', planned: 1, actual: 0, plannedTotal: 4, actualTotal: 3 },
    ])
  })
  it('固定し直す前の結果は、実行したものに数えず、別に示す', () => {
    const { totals } = summarizeProgress([item({ latest: 'PASS', first: 'PASS', attempts: 1, stale: true }), item({ latest: 'PASS', first: 'PASS', attempts: 1 })], '2026-10-05')
    expect(totals).toMatchObject({ total: 2, stale: 1, executed: { n: 1, of: 2 }, cases: { none: 1, pass: 1 } })
  })
  it('予定を過ぎて判定のないもの、担当と予定のないものを数える。当日はまだ遅れとしない', () => {
    const list = [item(), item({ assignee: null }), item({ plannedOn: null }), item({ latest: 'REVIEW', first: 'REVIEW', judgedOn: '2026-10-03' })]
    expect(summarizeProgress(list, '2026-10-02').totals.late).toBe(0)
    const p = summarizeProgress(list, '2026-10-03')
    expect(p.totals).toMatchObject({ late: 2, unassigned: 1, unplanned: 1, executed: { n: 0, of: 4 }, cases: { review: 1, none: 3 } })
    expect(p.assignees.map((a) => [a.key, a.total, a.late])).toEqual([['a', 3, 1], [null, 1, 1]])
  })
  it('順番を保って、日にほぼ均等に割り振る', () => {
    expect(spreadOver([1, 2, 3, 4, 5], ['d1', 'd2']).map(([, d]) => d)).toEqual(['d1', 'd1', 'd1', 'd2', 'd2'])
    expect(spreadOver([1], ['d1', 'd2', 'd3'])).toEqual([[1, 'd1']])
  })
})
