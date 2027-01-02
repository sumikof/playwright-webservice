import { randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as s from '../src/db/schema/index.js'
import { createHarness, createTestDb, type Client, type Harness, type TestDb, type TestProject } from './harness.js'

let t: TestDb
let h: Harness
beforeAll(async () => {
  t = await createTestDb()
  h = createHarness(t)
})
afterAll(() => t.drop())

const text = (v: string) => ({ k: 'text', v })
const num = (v: string) => ({ k: 'number', v })
const col = (key: string, o = {}) => ({ key, title: key, role: 'input', type: 'text', required: false, sensitive: false, ...o })
const setup = async (columns = [col('name1'), col('qty', { type: 'number' })]) => {
  const p = await h.project()
  const id = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: 'IT-01', name: '受注登録' })).body.id as string
  const base = `${p.base}/specs/${id}`
  expect((await p.designer.put(`${base}/definition`, { columns, steps: [] }, 1)).status).toBe(200)
  const save = (b: object, c: Client = p.designer, key?: string) => c.batch(`${base}/cases/batchUpdate`, b, key)
  const order = async (): Promise<string[]> => (await p.viewer.post(`${base}/cases/query`)).body.items.map((i: { id: string }) => i.id)
  const get = async (id: string) => (await p.viewer.post(`${base}/cases/batchGet`, { ids: [id] })).body.items[0]
  /** コードの列だけを順に見る */
  const codes = async (): Promise<string> => {
    const ids = await order()
    if (ids.length === 0) return ''
    const items = (await p.viewer.post(`${base}/cases/batchGet`, { ids })).body.items as { id: string; code: string }[]
    return ids.map((i) => items.find((x) => x.id === i)!.code).join(',')
  }
  const add = async (...names: string[]): Promise<string[]> => {
    const ids = names.map(() => randomUUID())
    const last = (await order()).at(-1) ?? null
    const r = await save({ creates: names.map((code, i) => ({ id: ids[i], afterId: i ? ids[i - 1] : last, code, values: { name1: text(code), qty: num('1') } })) })
    expect(r.status).toBe(200)
    return ids
  }
  return { p, id, base, save, order, get, codes, add }
}

describe('フォルダと仕様', () => {
  it('フォルダを移動でき、自分の中へは移動できない', async () => {
    const p = await h.project()
    const make = async (name: string, parentId: string | null) => (await p.designer.post(`${p.base}/folders`, { kind: 'integration', parentId, name })).body
    const [a, b] = [await make('受注', null), await make('出荷', null)]
    const child = await make('明細', a.id)
    expect((await make('明細', a.id)).error.issues[0].path).toBe('name')
    expect((await p.designer.patch(`${p.base}/folders/${a.id}`, 1, { parentId: child.id })).body.error.issues[0].message).toContain('自分の中')
    const results = await Promise.all([p.designer.patch(`${p.base}/folders/${a.id}`, 1, { parentId: b.id }), p.designer.patch(`${p.base}/folders/${b.id}`, 1, { parentId: a.id })])
    expect(results.map((r) => r.status).sort()).toEqual([204, 400])
    expect((await p.designer.delete(`${p.base}/folders/${child.id}`)).status).toBe(204)
    const spec = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: a.id, code: 'X', name: 'x' })).body.id
    expect((await p.designer.delete(`${p.base}/folders/${a.id}`)).status).toBe(409)
    await p.designer.patch(`${p.base}/specs/${spec}`, 1, { archived: true })
    expect((await p.designer.get(`${p.base}/specs?kind=integration`)).body.items).toEqual([])
  })
  it('仕様の名前を変えると履歴に前後が残る', async () => {
    const { p, base } = await setup()
    expect((await p.designer.patch(base, 2, { name: '受注登録(改)' })).body).toEqual({ version: 3 })
    expect((await p.designer.patch(base, 2, { name: 'x' })).body.error).toMatchObject({ code: 'CONFLICT', current: { name: '受注登録(改)', version: 3 } })
    const history = (await p.viewer.get(`${base}/history`)).body.items
    expect(history[0]).toMatchObject({ version: 3, actor: expect.stringContaining('利用者'), diff: { name: ['受注登録', '受注登録(改)'] } })
    expect(history).toHaveLength(3)
  })
})

describe('件数', () => {
  it('仕様の一覧に、削除を除いたケース数が出る', async () => {
    const { p, save, add } = await setup()
    const [a] = await add('A', 'B', 'C')
    await save({ deletes: [{ id: a, version: 1 }] })
    expect((await p.viewer.get(`${p.base}/specs?kind=integration`)).body.items[0].caseCount).toBe(2)
  })
})

describe('列の定義', () => {
  it('列の型を変えると値を読み直し、読めない値は原文を残す', async () => {
    const { p, base, save, get, add } = await setup()
    const [a, b] = await add('A', 'B') as [string, string]
    await save({ updates: [{ id: a, version: 1, values: { name1: text('1,200') } }, { id: b, version: 1, values: { name1: text('十個') } }] })
    const r = await p.designer.put(`${base}/definition`, { columns: [col('name1', { type: 'number' }), col('qty', { type: 'number' })], steps: [] }, 2)
    expect(r.body).toEqual({ version: 3, convertedCases: 2 })
    expect((await get(a)).values.name1).toEqual(num('1200'))
    expect(await get(b)).toMatchObject({ version: 3, values: { name1: { k: 'invalid', raw: '十個', reason: 'number' } } })
    await p.designer.put(`${base}/definition`, { columns: [col('name1'), col('qty', { type: 'number' })], steps: [] }, 3)
    expect((await get(b)).values.name1).toEqual(text('十個'))
  })
  it('列を消しても値は残り、同じ参照名で作り直すと戻る', async () => {
    const { p, base, get, add } = await setup()
    const [a] = await add('A') as [string]
    await p.designer.put(`${base}/definition`, { columns: [col('qty', { type: 'number' })], steps: [] }, 2)
    await p.designer.put(`${base}/definition`, { columns: [col('qty', { type: 'number' }), col('name1')], steps: [] }, 3)
    expect((await get(a)).values).toEqual({ name1: text('A'), qty: num('1') })
  })
  it('重複・組み込み名・空の選択肢を、場所を示して拒否する', async () => {
    const { p, base } = await setup()
    const r = await p.designer.put(`${base}/definition`, { columns: [col('a'), col('a'), col('code'), col('s', { type: 'select' })], steps: [] }, 2)
    expect(r.body.error.issues.map((i: { path: string }) => i.path)).toEqual(['columns.1.key', 'columns.2.key', 'columns.3.options'])
  })
})

describe('ケースの保存', () => {
  it('値の種類を区別したまま保存し、未設定にした列は消える', async () => {
    const { save, get, add } = await setup([col('a'), col('b'), col('c'), col('d', { type: 'number' }), col('name1'), col('qty', { type: 'number' })])
    const [id] = await add('A') as [string]
    const values = { a: { k: 'null' }, b: text(''), c: { k: 'ref', path: 'shared.customer.A.code' }, d: num('12345678901234567890.1230'), name1: { k: 'unset' } }
    expect((await save({ updates: [{ id, version: 1, values }] })).body).toEqual({ versions: { [id]: 2 } })
    const { name1: _, ...rest } = values
    expect((await get(id)).values).toEqual({ ...rest, qty: num('1') })
  })
  it('追加した行を指定の位置へ入れ、同じ場所への挿入を繰り返しても順序を保つ', async () => {
    const { save, codes, add } = await setup()
    const [a] = await add('A', 'B') as [string]
    const first = randomUUID()
    await save({ creates: [{ id: first, afterId: null, code: '先頭', values: {} }] })
    for (let i = 0; i < 60; i++) expect((await save({ creates: [{ id: randomUUID(), afterId: a, code: `n${i}`, values: {} }] })).status).toBe(200)
    expect(await codes()).toBe(['先頭', 'A', ...Array.from({ length: 60 }, (_, i) => `n${59 - i}`), 'B'].join(','))
  })
  it('1件でも競合すれば全件を保存せず、現在の内容を返す', async () => {
    const { p, save, get, add } = await setup()
    const [a, b, c] = await add('A', 'B', 'C') as [string, string, string]
    const other = await h.user()
    await h.join(p.id, other.userId, 'designer')
    await save({ updates: [{ id: b, version: 1, values: { qty: num('9') } }], deletes: [{ id: c, version: 1 }] }, other)
    const r = await save({ updates: [a, b, c].map((id) => ({ id, version: 1, values: { qty: num('5') } })) })
    expect(r.body.error).toMatchObject({ code: 'CONFLICT', current: [{ id: b, current: { version: 2, values: { qty: num('9') } } }, { id: c, current: null }] })
    expect((await get(a)).version).toBe(1)
  })
  it('同時の保存は一方だけが成立する', async () => {
    const { save, get, add } = await setup()
    const [a] = await add('A') as [string]
    const results = await Promise.all(['1', '2', '3', '4'].map((v) => save({ updates: [{ id: a, version: 1, values: { qty: num(v) } }] })))
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409])
    expect((await get(a)).version).toBe(2)
  })
  it('応答を失って再送しても、二重に反映しない', async () => {
    const { save, order } = await setup()
    const body = { creates: [{ id: randomUUID(), afterId: null, code: 'A', values: {} }] }
    const key = randomUUID()
    const results = await Promise.all([1, 2, 3].map(() => save(body, undefined, key)))
    expect(results.map((r) => [r.status, r.body])).toEqual(Array(3).fill([200, { versions: { [body.creates[0]!.id]: 1 } }]))
    expect(await order()).toHaveLength(1)
    expect((await save({ deletes: [] }, undefined, key)).status).toBe(422)
  })
  it('削除した行を、同じIDで元の値のまま戻せる', async () => {
    const { save, get, codes, add } = await setup()
    const [a, b] = await add('A', 'B', 'C') as [string, string]
    await save({ deletes: [{ id: b, version: 1 }] })
    expect(await codes()).toBe('A,C')
    expect((await save({ creates: [{ id: b, afterId: a, code: 'B', values: { qty: num('1') } }] })).body).toEqual({ versions: { [b]: 3 } })
    expect(await codes()).toBe('A,B,C')
    expect((await get(b)).values).toEqual({ qty: num('1') })
  })
  it('ケースIDの入れ替えはでき、重複は行を示して拒否する。空のIDは重複とみなさない', async () => {
    const { save, codes, add } = await setup()
    const [a, b] = await add('A', 'B', '', '') as [string, string]
    expect((await save({ updates: [{ id: a, version: 1, code: 'B', values: {} }, { id: b, version: 1, code: 'A', values: {} }] })).status).toBe(200)
    expect(await codes()).toBe('B,A,,')
    const dup = await save({ updates: [{ id: a, version: 2, code: 'A', values: {} }] })
    expect(dup.body.error.issues).toEqual([{ path: `${a}.code`, message: 'ケースID A が重複しています' }])
  })
  it('変更した項目の前後が履歴に残る', async () => {
    const { p, save, add } = await setup()
    const [a] = await add('A') as [string]
    await save({ updates: [{ id: a, version: 1, note: '確認済み', values: { qty: num('2') } }] })
    const items = (await p.viewer.get(`${p.base}/cases/${a}/history`)).body.items
    expect(items[0]).toMatchObject({ version: 2, diff: { note: ['', '確認済み'], qty: [num('1'), num('2')] } })
    expect(items[1].diff.created.code).toBe('A')
  })
  it('検索は全列を対象にし、記号をそのまま探す', async () => {
    const { p, base, save, add } = await setup()
    const [a, b] = await add('A', 'B', 'C') as [string, string]
    await save({ updates: [{ id: a, version: 1, values: { name1: text('100%引き') } }, { id: b, version: 1, note: '100円引き', values: {} }] })
    const find = async (q: string) => (await p.viewer.post(`${base}/cases/query`, { q })).body.items.map((i: { id: string }) => i.id)
    expect(await find('100%')).toEqual([a])
    expect(await find('100')).toEqual([a, b])
    expect((await p.viewer.post(`${base}/cases/query`, { verdicts: ['PASS'] })).body.items).toEqual([])
    expect((await p.viewer.post(`${base}/cases/query`, { verdicts: ['PENDING'] })).body.items).toHaveLength(3)
  })
  it('10,000件を保存・取得できる(時間は記録のみ)', async () => {
    const { p, base, save, order } = await setup(Array.from({ length: 40 }, (_, i) => col(`c${i}`)))
    const ids = Array.from({ length: 10_000 }, () => randomUUID())
    const values = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`c${i}`, text(`値${i}`)]))
    const time = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const start = performance.now()
      const r = await work()
      console.info(`${name}: ${Math.round(performance.now() - start)} ms`)
      return r
    }
    const created = await time('10,000行×40列の追加', () => save({ creates: ids.map((id, i) => ({ id, afterId: i ? ids[i - 1] : null, code: `Q${i}`, values })) }))
    expect(created.status).toBe(200)
    expect(await time('全件のIDと結果', order)).toEqual(ids)
    await time('全件の内容(1,000件ずつ)', async () => { for (let i = 0; i < 10; i++) await p.viewer.post(`${base}/cases/batchGet`, { ids: ids.slice(i * 1000, (i + 1) * 1000) }) })
    expect((await time('10,000行の1列を更新', () => save({ updates: ids.map((id) => ({ id, version: 1, values: { c1: text('x') } })) }))).status).toBe(200)
    expect((await time('100行の更新', () => save({ updates: ids.slice(0, 100).map((id) => ({ id, version: 2, values: { c1: text('y') } })) }))).status).toBe(200)
  })
})

describe('CSV', () => {
  const columns = [col('name1', { title: '得意先' }), col('qty', { title: '数量', type: 'number' }), col('pw', { title: 'パスワード', sensitive: true })]
  const csvSetup = async () => {
    const x = await setup(columns)
    const [a, b] = [randomUUID(), randomUUID()]
    expect((await x.save({ creates: [
      { id: a, afterId: null, code: 'C1', name: '=HYPERLINK("x")', tags: ['正常', '優先'], note: '1行目\n2行目', values: { name1: text('0012'), qty: num('1200'), pw: text('himitsu') } },
      { id: b, afterId: a, code: 'C2', values: { name1: { k: 'null' }, pw: { k: 'ref', path: 'shared.a.b' } } },
    ] })).status).toBe(200)
    const exported = async () => (await x.p.viewer.get(`${x.base}/cases/export`))
    const plan = async (csv: string, c: Client = x.p.designer) => c.post(`${x.base}/cases/import`, { csv })
    return { ...x, a, b, exported, plan }
  }
  it('出力した内容は、機密を伏せ、数式にならず、そのまま取り込んでも何も変わらない', async () => {
    const x = await csvSetup()
    const r = await x.exported()
    expect(r.headers.get('content-disposition')).toContain('IT-01.csv')
    expect(r.body).toContain('ケースID [code],名称 [name],得意先 [name1],数量 [qty],パスワード [pw]')
    expect(r.body).toContain(`C1,"'=HYPERLINK(""x"")",'0012,1200,＊＊＊`)
    expect(r.body).not.toContain('himitsu')
    expect((await x.plan(r.body)).body).toMatchObject({ rows: 2, unchanged: 2, creates: [], updates: [], notes: [] })
    // Excel が日付や区切りを書き換え、空行を残しても同じに読む
    expect((await x.plan(`${r.body.replaceAll('\r\n', '\n').replace(',1200,', ',"1,200",')},,,,,,,,\n`)).body).toMatchObject({ rows: 2, unchanged: 2 })
    const [log] = await t.db.select().from(s.auditLog).where(eq(s.auditLog.action, 'case.export')).limit(1)
    expect(log).toMatchObject({ detail: { format: 'csv', count: 2 } })
  })
  it('変わる項目だけを返し、保存はしない。返した内容はそのまま保存でき、伏せた値は残る', async () => {
    const x = await csvSetup()
    const csv = `${(await x.exported()).body.replace("'0012", '東京').replace(',1200,', ',十個,')}C3,新規,大阪,5,＊＊＊,,,,\n`
    const { body } = await x.plan(csv)
    expect(body).toMatchObject({
      rows: 3, unchanged: 1, invalid: 1, notes: [expect.stringContaining('伏せられている')],
      updates: [{ line: 2, id: x.a, version: 1, stale: false, values: { name1: text('東京'), qty: { k: 'invalid', raw: '十個', reason: 'number' } } }],
      creates: [{ line: 4, code: 'C3', name: '新規', values: { name1: text('大阪'), qty: num('5') } }],
    })
    expect(Object.keys(body.updates[0])).not.toContain('code')
    expect(await x.codes()).toBe('C1,C2')
    const drop = ({ line: _l, stale: _s, ...r }: { line: number; stale?: boolean }) => r
    expect((await x.save({ creates: body.creates.map((c: { line: number }) => ({ ...drop(c), id: randomUUID(), afterId: x.b })), updates: body.updates.map(drop) })).status).toBe(200)
    const saved = (await x.p.designer.post(`${x.base}/cases/batchGet`, { ids: [x.a] })).body.items[0]
    expect(saved.values).toMatchObject({ name1: text('東京'), pw: text('himitsu') })
    expect(await x.codes()).toBe('C1,C2,C3')
  })
  it('機密を外した後に古いファイルを取り込んでも、伏せた印で値を上書きしない', async () => {
    const x = await csvSetup()
    const csv = (await x.exported()).body
    const spec = (await x.p.viewer.get(x.base)).body
    expect((await x.p.designer.put(`${x.base}/definition`, { columns: columns.map((c) => ({ ...c, sensitive: false })), steps: spec.steps }, spec.version)).status).toBe(200)
    expect((await x.plan(csv)).body).toMatchObject({ unchanged: 2, updates: [] })
  })
  it('編集していない入力エラーの値を、正しい値に変えない', async () => {
    const x = await csvSetup()
    for (const raw of ['1E5', '=1+1', '12:30', '-5x', '1/5', '十個']) {
      const version = (await x.get(x.a)).version
      expect((await x.save({ updates: [{ id: x.a, version, values: { qty: { k: 'invalid', raw, reason: 'number' } } }] })).status).toBe(200)
      expect((await x.plan((await x.exported()).body)).body, raw).toMatchObject({ unchanged: 2, updates: [] })
    }
  })
  it('出力した後に変更された行を示す', async () => {
    const x = await csvSetup()
    const csv = (await x.exported()).body.replace("'0012", '東京')
    await x.save({ updates: [{ id: x.a, version: 1, note: '変更', values: {} }] })
    expect((await x.plan(csv)).body.updates).toMatchObject([{ id: x.a, version: 2, stale: true, note: '1行目\n2行目' }])
  })
  it('題名だけの見出しと、IDのない行を、ケースIDで見分ける。ない列は変えない', async () => {
    const x = await csvSetup()
    expect((await x.plan('ケースID,得意先,メモ\nC1,大阪,x\nC9,名古屋,\n')).body).toMatchObject({
      updates: [{ id: x.a, values: { name1: text('大阪') } }], creates: [{ code: 'C9' }], notes: ['定義にない列は取り込みません: メモ'],
    })
    // 別の仕様から出力した行
    const other = await csvSetup()
    expect((await x.plan((await other.exported()).body)).body).toMatchObject({ unchanged: 2, notes: [expect.stringContaining('2件')] })
  })
  it('取り込めない行を、行番号で示して全体を拒否する', async () => {
    const x = await csvSetup()
    const csv = (await x.exported()).body as string
    const bad = async (c: string) => (await x.plan(c)).body.error
    expect((await bad(`${csv}C2,重複,,,,,,,\n`)).issues).toEqual([{ path: '4行目', message: expect.stringContaining('3行目と同じケース') }])
    expect((await bad('ケースID\nN1\nN1\n')).issues).toEqual([{ path: '2行目', message: 'ケースID N1 が重複しています' }, { path: '3行目', message: 'ケースID N1 が重複しています' }])
    expect((await bad('ケースID\nN1,余分\n')).issues[0].message).toContain('見出しより多く')
    expect((await bad('ケースID,名称\n"N1')).message).toContain('閉じていません')
    expect((await bad('a,b\n1,2\n')).message).toContain('見出しがありません')
    expect((await bad('')).message).toContain('見出しがありません')
    expect((await bad(`ケースID,名称\nN1,${'あ'.repeat(2001)}\n`)).issues[0].message).toContain('長すぎます')
    expect((await bad('ケースID,ケースID\n')).message).toContain('同じ列が複数')
  })
  it('出力は閲覧者以上、取り込みは設計者以上。他プロジェクトからは見えない', async () => {
    const x = await csvSetup()
    expect((await x.plan('ケースID\n', x.p.executor)).status).toBe(403)
    expect((await x.p.outsider.get(`${x.base}/cases/export`)).status).toBe(404)
    const other = await h.project()
    expect((await other.admin.get(`${other.base}/specs/${x.id}/cases/export`)).status).toBe(404)
    expect((await other.admin.post(`${other.base}/specs/${x.id}/cases/import`, { csv: 'ケースID\n' })).status).toBe(404)
  })
  it('10,000件を出力し、差分を計算できる(時間は記録のみ)', async () => {
    const x = await setup(columns)
    const n = 10_000
    const ids = Array.from({ length: n }, () => randomUUID())
    await x.save({ creates: ids.map((id, i) => ({ id, afterId: i ? ids[i - 1] : null, code: `P${i}`, values: { name1: text(`00${i}`), qty: num('1') } })) })
    const t0 = performance.now()
    const csv = (await x.p.viewer.get(`${x.base}/cases/export`)).body as string
    const t1 = performance.now()
    const r = await x.p.designer.post(`${x.base}/cases/import`, { csv: csv.replaceAll(',1,', ',2,') })
    console.log(`CSV 10,000件 出力 ${Math.round(t1 - t0)}ms 差分 ${Math.round(performance.now() - t1)}ms ${Math.round(csv.length / 1024)}KB`)
    expect(r.body.updates).toHaveLength(n)
  })
})

describe('共通データ', () => {
  const make = async (p: TestProject) => {
    const id = (await p.designer.post(`${p.base}/shared-data`, { code: 'customer', name: '得意先' })).body.id as string
    const { role: _, ...c } = col('code')
    await p.designer.patch(`${p.base}/shared-data/${id}`, 1, { columns: [c] })
    return { id, rows: `${p.base}/shared-data/${id}/rows` }
  }
  it('行と環境別の上書きを保存し、参照の候補に出る', async () => {
    const p = await h.project()
    const env = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id
    const { id, rows } = await make(p)
    const [a, b] = [randomUUID(), randomUUID()]
    const r = await p.designer.batch(`${rows}/batchUpdate`, { creates: [{ id: a, key: 'A', environmentId: null, values: { code: text('001') } }, { id: b, key: 'A', environmentId: env, values: { code: text('901') } }] })
    expect(r.body).toEqual({ versions: { [a]: 1, [b]: 1 } })
    expect((await p.viewer.get(rows)).body.items.map((x: { environmentId: string | null }) => x.environmentId)).toEqual([null, env])
    expect((await p.viewer.get(`${p.base}/references`)).body.items).toEqual([{ path: 'shared.customer.A.code', label: '得意先 code' }])
    const dup = await p.designer.batch(`${rows}/batchUpdate`, { updates: [{ id: b, version: 1, environmentId: null }] })
    expect(dup.body.error.issues[0].path).toBe('key')
    expect((await p.designer.batch(`${rows}/batchUpdate`, { updates: [{ id: a, version: 1, environmentId: env }, { id: b, version: 1, environmentId: null }] })).status).toBe(200)
    expect((await p.designer.batch(`${rows}/batchUpdate`, { deletes: [{ id: a, version: 1 }] })).body.error.current[0].current.version).toBe(2)
    expect((await p.viewer.get(`${p.base}/shared-data/${id}/history`)).body.items).toHaveLength(4)
  })
  it('他プロジェクトの環境は指定できない', async () => {
    const [p, q] = [await h.project(), await h.project()]
    const env = (await q.admin.post(`${q.base}/environments`, { name: 'ST' })).body.id
    const { rows } = await make(p)
    expect((await p.designer.batch(`${rows}/batchUpdate`, { creates: [{ id: randomUUID(), key: 'A', environmentId: env, values: {} }] })).status).toBe(404)
  })
})

describe('権限と分離', () => {
  it('参照は閲覧者以上、変更は設計者以上', async () => {
    const { p, base, id } = await setup()
    const setId = (await p.designer.post(`${p.base}/shared-data`, { code: 'x', name: 'x' })).body.id
    const calls: [string, (c: Client) => Promise<{ status: number }>, number][] = [
      ['フォルダの一覧', (c) => c.get(`${p.base}/folders?kind=integration`), 0], ['仕様の一覧', (c) => c.get(`${p.base}/specs?kind=integration`), 0],
      ['仕様', (c) => c.get(base), 0], ['ケースの検索', (c) => c.post(`${base}/cases/query`), 0], ['ケースの取得', (c) => c.post(`${base}/cases/batchGet`, { ids: [id] }), 0],
      ['履歴', (c) => c.get(`${base}/history`), 0], ['共通データ', (c) => c.get(`${p.base}/shared-data`), 0], ['共通データの行', (c) => c.get(`${p.base}/shared-data/${setId}/rows`), 0],
      ['参照の候補', (c) => c.get(`${p.base}/references`), 0],
      ['フォルダの作成', (c) => c.post(`${p.base}/folders`, { kind: 'integration', parentId: null, name: c.loginName }), 2],
      ['仕様の作成', (c) => c.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: c.loginName, name: 'x' }), 2],
      ['ケースの保存', (c) => c.batch(`${base}/cases/batchUpdate`, {}), 2], ['共通データの作成', (c) => c.post(`${p.base}/shared-data`, { code: c.loginName, name: 'x' }), 2],
      ['共通データの保存', (c) => c.batch(`${p.base}/shared-data/${setId}/rows/batchUpdate`, {}), 2],
    ]
    const roles = [p.viewer, p.executor, p.designer, p.admin]
    for (const [name, call, min] of calls) {
      const got = []
      for (const c of roles) got.push((await call(c)).status < 300)
      expect([name, got]).toEqual([name, roles.map((_, i) => i >= min)])
      expect([name, (await call(p.outsider)).status]).toEqual([name, 404])
    }
  })
  it('自分のプロジェクトのURLに他プロジェクトのIDを入れても、読み書きできない', async () => {
    const [a, b] = [await setup(), await setup()]
    const [victim] = await b.add('秘') as [string]
    const [mine] = await a.add('A') as [string]
    const c = a.p.admin
    const foreign = `${a.p.base}/specs/${b.id}`
    for (const r of [await c.get(foreign), await c.post(`${foreign}/cases/query`), await c.batch(`${foreign}/cases/batchUpdate`, {}), await c.put(`${foreign}/definition`, { columns: [], steps: [] }, 2)]) expect(r.status).toBe(404)
    expect((await c.post(`${a.base}/cases/batchGet`, { ids: [victim, mine] })).body.items).toHaveLength(1)
    expect((await c.get(`${a.p.base}/cases/${victim}/history`)).body.items).toEqual([])
    expect((await a.save({ updates: [{ id: victim, version: 1, values: {} }] }, c)).body.error.current).toEqual([{ id: victim, current: null }])
    expect((await a.save({ creates: [{ id: victim, afterId: null, code: '乗取', values: {} }] }, c)).status).toBe(400)
    const [row] = await t.db.select().from(s.testCase).where(eq(s.testCase.id, victim))
    expect(row).toMatchObject({ code: '秘', specId: b.id })
  })
})

it('全件の結果は縮めて返し、縮められない相手にも同じ内容を返す。権限のない人には返さない', async () => {
  const p = await h.project()
  const id = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: 'GZ', name: 'n' })).body.id as string
  await p.designer.batch(`${p.base}/specs/${id}/cases/batchUpdate`, { creates: [{ id: randomUUID(), afterId: null, code: 'A', values: {} }], updates: [], deletes: [] })
  const ask = (c: typeof p.viewer, headers = {}) => h.app.request(`${p.base}/specs/${id}/cases/query`, { method: 'POST', headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, 'content-type': 'application/json', ...headers }, body: '{}' })
  const packed = await ask(p.viewer, { 'accept-encoding': 'br, gzip' })
  expect(packed.headers.get('content-encoding')).toBe('gzip')
  const plain = await ask(p.viewer)
  expect(plain.headers.get('content-encoding')).toBeNull()
  const body = await plain.json() as { items: unknown[] }
  expect(body.items).toHaveLength(1)
  expect(JSON.parse(gunzipSync(Buffer.from(await packed.arrayBuffer())).toString())).toEqual(body)
  expect((await ask(p.outsider, { 'accept-encoding': 'gzip' })).status).toBe(404)
})
