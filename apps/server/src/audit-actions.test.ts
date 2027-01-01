import { AUDIT_ACTIONS } from '@pws/shared'
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('監査に残す操作には、全て利用者向けの名前がある', () => {
  const files = readdirSync(new URL('.', import.meta.url), { recursive: true, encoding: 'utf8' }).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f) && !/^(http|db)\//.test(f))
  const used = new Set(files.flatMap((f) => [...readFileSync(new URL(f, import.meta.url), 'utf8').matchAll(/\baction: ([^\n{}]*?),? (?:projectId|targetType|outcome|detail|\.\.\.|\})/g)].flatMap((m) => [...m[1]!.matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map((x) => x[1]!))))
  for (const type of ['requirement', 'condition']) used.add(`${type}.batch_update`)
  expect(used.size).toBeGreaterThan(60)
  expect([...used].filter((a) => !Object.hasOwn(AUDIT_ACTIONS, a))).toEqual([])
  expect(Object.keys(AUDIT_ACTIONS).filter((a) => !used.has(a))).toEqual([])
})
