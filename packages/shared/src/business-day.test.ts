import { describe, expect, it } from 'vitest'
import { businessDays, fiscalYearEnd, lastBusinessDay, monthEnd, parseBusinessDate, todayInTokyo, tokyoTime } from './business-day.js'
import { conditionOf, expand, lastDay, waitChecks, waitMet } from './graph.js'
import type { StepDef, WaitRule } from './definition.js'

const weekend = { closedWeekdays: [0, 6], exceptions: {} }
describe('営業日', () => {
  it.each([
    ['週末を飛ばす', weekend, '2026-10-01', 2, ['2026-10-01', '2026-10-02', '2026-10-05']],
    ['月末をまたぐ', weekend, '2026-10-30', 1, ['2026-10-30', '2026-11-02']],
    ['年末年始の休業', { closedWeekdays: [0, 6], exceptions: { '2026-12-31': false, '2027-01-01': false } }, '2026-12-30', 1, ['2026-12-30', '2027-01-04']],
    ['土曜の臨時営業', { closedWeekdays: [0, 6], exceptions: { '2026-10-03': true } }, '2026-10-02', 2, ['2026-10-02', '2026-10-03', '2026-10-05']],
    ['うるう日', { closedWeekdays: [], exceptions: {} }, '2028-02-28', 2, ['2028-02-28', '2028-02-29', '2028-03-01']],
    ['休業日に始めても D0 は動かさない', weekend, '2026-10-03', 1, ['2026-10-03', '2026-10-05']],
  ])('%s', (_, c, from, n, expected) => expect(businessDays(c, from, n)).toEqual(expected))
  it('営業日がないカレンダーでは、止まらずにエラーにする', () => expect(() => businessDays({ closedWeekdays: [0, 1, 2, 3, 4, 5, 6], exceptions: {} }, '2026-10-01', 1)).toThrow('営業日がありません'))
  it.each([['20261001', '2026-10-01'], ['2026/10/1', '2026-10-01'], ['2026-10-01T00:00:00.000Z', '2026-10-01'], ['2026-09-30T15:00:00.000Z', '2026-10-01'], ['2026-09-30 15:00:00+00', '2026-10-01'], ['2026-10-01T00:00:00+0900', '2026-10-01'], ['2026-10-01T00:00:00', '2026-10-01'], [20261001, '2026-10-01'], ['2026-02-30', undefined], ['20261301', undefined], ['', undefined], [null, undefined], ['2026/10-01', undefined]])('日付の読み取り %s', (v, expected) => expect(parseBusinessDate(v)).toBe(expected))
  it('日本時間で日を決める', () => {
    expect(todayInTokyo(new Date('2026-09-30T15:00:00Z'))).toBe('2026-10-01')
    expect(tokyoTime('2026-10-01', '09:30').toISOString()).toBe('2026-10-01T00:30:00.000Z')
  })
})
describe('待機の条件', () => {
  const [date, batch, human]: WaitRule[] = [{ kind: 'business_date', day: 1 }, { kind: 'batch', key: 'A', day: 1 }, { kind: 'manual', label: '確認' }]
  const rule: WaitRule = { all: [date!, { any: [batch!, human!] }] }
  it.each([[[true, true, false], true], [[true, false, true], true], [[false, true, true], false], [[true, false, false], false]])('組合せ %j → %s', (met, expected) => expect(waitMet(rule, met)).toBe(expected))
  it('現れる順に並べ、最後の営業日を求める', () => {
    expect(waitChecks(rule)).toEqual([date, batch, human])
    const wait = { key: 'w', name: 'w', assertions: [], kind: 'wait', condition: rule } as StepDef
    expect(lastDay({ columns: [], steps: [wait] })).toBe(1)
    expect(lastDay({ columns: [], steps: [{ key: 'v', name: 'v', assertions: [], kind: 'verify' }] })).toBeUndefined()
    expect(lastDay({ columns: [], steps: [] }, [{ a: { k: 'ref', path: 'day.3' } }])).toBe(3)
    expect(lastDay({ columns: [], steps: [{ ...wait, condition: { kind: 'datetime', day: 0, time: '18:00' } } as StepDef] })).toBeUndefined()
  })
  it('翌日の人の確認は、業務日付も待つ', () => expect(waitChecks(conditionOf({ key: 'm', name: 'm', assertions: [], kind: 'manual', instruction: '見る', requireComment: false, day: 1 }))).toHaveLength(2))
  it('共通手順の中の日は、呼び出す工程の日から数える', () => {
    const inner = { key: 'w', name: 'w', assertions: [], kind: 'wait', condition: rule, deadline: { day: 1, time: '12:00' } } as StepDef
    const set = { key: 's', name: 's', assertions: [], kind: 'set_variable', set: [{ name: 'd', value: { from: 'ref', path: 'day.0' } }] } as StepDef
    const { definition } = expand({ columns: [], steps: [{ key: 'p', name: 'p', assertions: [], kind: 'procedure', procedureId: 'P', inputs: {}, day: 2 }] }, new Map([['P', { name: 'P', definition: { columns: [], steps: [inner, set] } }]]))
    expect(definition.steps[0]).toMatchObject({ day: 2, deadline: { day: 3 }, condition: { all: [{ day: 3 }, { any: [{ day: 3 }, {}] }] } })
    expect(definition.steps[1]).toMatchObject({ set: [{ value: { path: 'day.2' } }] })
  })
  it.each([
    ['月末', monthEnd('2026-10-15'), '2026-10-31'], ['末日から翌月末', monthEnd('2026-01-31', 1), '2026-02-28'], ['うるう年', monthEnd('2028-01-31', 1), '2028-02-29'], ['年をまたぐ', monthEnd('2026-12-01', 1), '2027-01-31'], ['前の月', monthEnd('2026-01-10', -1), '2025-12-31'],
    ['年度末は3月', fiscalYearEnd('2026-04-01'), '2027-03-31'], ['3月中は同じ年', fiscalYearEnd('2027-03-31'), '2027-03-31'], ['次の年度', fiscalYearEnd('2027-01-04', 1), '2028-03-31'],
    ['末日が営業日', lastBusinessDay(weekend, '2026-09-30'), '2026-09-30'], ['末日が週末', lastBusinessDay(weekend, '2026-10-31'), '2026-10-30'], ['末日が年末の休業', lastBusinessDay({ closedWeekdays: [0, 6], exceptions: { '2026-12-31': false } }, '2026-12-31'), '2026-12-30'],
  ])('%s', (_, actual, expected) => expect(actual).toBe(expected))
})
