import { describe, expect, it } from 'vitest'
import { contentHash, diffContract, readCatalog } from './contract.js'

const body = (schema: unknown): unknown => ({ content: { 'application/json': { schema } } })
const doc = {
  paths: {
    '/scenarios/a/runs': { post: { requestBody: body({ $ref: '#/components/schemas/In' }) } },
    '/scenarios/a/runs/{runId}': { get: { responses: { 200: body({ type: 'object', properties: { data: { type: 'object', properties: { x: { type: 'string' } } } } }) } } },
  },
  components: { schemas: { In: { type: 'object', properties: { n: { type: 'number' }, self: { $ref: '#/components/schemas/In' } } } } },
}
const item = (id: string) => ({ id, summary: id, tags: [] })

describe('契約の読み取り', () => {
  it('参照を展開し、循環は打ち切る', () => {
    const { entries } = readCatalog({ scenario: [item('a')], query: [] }, doc)
    expect(entries[0]).toMatchObject({ inputSchema: { properties: { n: { type: 'number' }, self: {} } }, outputSchema: { properties: { x: { type: 'string' } } } })
  })
  it('一覧にあって定義がないものは、問題として報告する', () => {
    expect(readCatalog({ scenario: [item('a'), item('b')], query: [item('q')] }, doc).issues.map((i) => i.path)).toEqual(['scenario:b', 'query:q'])
  })
})

describe('契約の比較', () => {
  it('キーの順序が違っても同じハッシュになる', () => {
    expect(contentHash({ a: 1, b: { c: [1, 2], d: null } })).toBe(contentHash({ b: { d: null, c: [1, 2] }, a: 1 }))
    expect(contentHash({ a: [1, 2] })).not.toBe(contentHash({ a: [2, 1] }))
  })
  it('追加・削除・型・必須・制約の違いを項目ごとに示す', () => {
    const s = (properties: unknown, required: string[] = []): unknown => ({ type: 'object', properties, required })
    const before = { inputSchema: s({ a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } }), outputSchema: { type: 'array', items: s({ id: { type: 'number' } }) } }
    const after = { inputSchema: s({ a: { type: 'string', maxLength: 5 }, b: { type: 'string' }, d: { type: 'number' } }, ['b']), outputSchema: { type: 'array', items: s({ id: { type: 'string' } }) } }
    expect(diffContract(before, after)).toEqual([
      { side: 'input', path: 'a', before: 'string', after: 'string maxLength=5' },
      { side: 'input', path: 'b', before: 'string', after: 'string 必須' },
      { side: 'input', path: 'c', before: 'string', after: null },
      { side: 'input', path: 'd', before: null, after: 'number' },
      { side: 'output', path: '[].id', before: 'number', after: 'string' },
    ])
    expect(diffContract(before, before)).toEqual([])
  })
})
