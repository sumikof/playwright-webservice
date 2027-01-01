import { expect, it } from 'vitest'
import { parseExceptions } from './ScenarioSettings'

it('例外の日を、貼り付けやすい書き方で読む', () => {
  expect(parseExceptions('2026-11-03 休 文化の日\n2026/11/7\t営業\n\n2026-12-31 年末休業').items).toEqual([
    { day: '2026-11-03', isBusinessDay: false, note: '文化の日' }, { day: '2026-11-07', isBusinessDay: true, note: '' }, { day: '2026-12-31', isBusinessDay: false, note: '年末休業' },
  ])
  expect(parseExceptions('2026-02-30 休').bad).toBe('2026-02-30 休')
  expect(parseExceptions('11/3 休').bad).toBe('11/3 休')
})
