import { expect, it } from 'vitest'
import { loadConfig } from './config.js'

it('既定値を補い、数値を変換する', () => {
  expect(loadConfig({ DATABASE_URL: 'postgres://u:p@h/db', PORT: '9000' })).toMatchObject({ PORT: 9000, LOG_LEVEL: 'info' })
})
it('不正な設定のエラーに値を含めない', () => {
  expect(() => loadConfig({ DATABASE_URL: 'mysql://u:hunter2@h/db' })).toThrow(/DATABASE_URL/)
  expect(() => loadConfig({ DATABASE_URL: 'mysql://u:hunter2@h/db' })).not.toThrow(/hunter2/)
})
