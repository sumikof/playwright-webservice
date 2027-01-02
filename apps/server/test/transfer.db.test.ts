import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ReadSheet, readWorkbook } from '../src/xlsx/read.js'
import { type Cell, writeWorkbook } from '../src/xlsx/write.js'
import type { Client, TestProject } from './harness.js'
import { check, column, constant, createScenarioWorld, eq, num, ref, text } from './scenario-fixture.js'

type World = Awaited<ReturnType<typeof createScenarioWorld>>
let w: World
beforeAll(async () => { w = await createScenarioWorld() })
afterAll(() => w.close())

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const bytesOf = async (who: Client, path: string): Promise<Uint8Array> => {
  const res = await w.h.app.request(path, { headers: { cookie: who.cookie } })
  expect(res.status).toBe(200)
  return new Uint8Array(await res.arrayBuffer())
}
const send = async (who: Client, base: string, bytes: Uint8Array) => {
  const res = await w.h.app.request(`${base}/imports`, { method: 'POST', headers: { cookie: who.cookie, 'x-csrf-token': who.csrf, 'content-type': XLSX }, body: bytes as Uint8Array<ArrayBuffer> })
  return { status: res.status, body: (await res.json()) as any } // eslint-disable-line @typescript-eslint/no-explicit-any
}
/** 出力したブックを、利用者が直したことにする */
class Book {
  constructor(readonly sheets: ReadSheet[]) {}
  static async of(who: Client, path: string): Promise<Book> { return new Book(await readWorkbook(await bytesOf(who, path))) }
  sheet(name: string): { rows: string[][]; col: (head: string) => number } {
    const s = this.sheets.find((x) => x.name === name)
    if (!s) throw new Error(`${name} がない: ${this.sheets.map((x) => x.name).join()}`)
    const width = Math.max(...s.rows.map((r) => r.cells.length))
    const rows = s.rows.map((r) => Array.from({ length: width }, (_, i) => r.cells[i]?.text ?? ''))
    return { rows, col: (h) => rows[0]!.findIndex((x) => x === h || x.endsWith(`[${h}]`)) }
  }
  edit(name: string, work: (rows: string[][], col: (head: string) => number) => void): this {
    const { rows, col } = this.sheet(name)
    work(rows, col)
    const at = this.sheets.findIndex((x) => x.name === name)
    this.sheets[at] = { name, rows: rows.map((r, i) => ({ line: i + 1, cells: r.map((t) => ({ text: t })) })) }
    return this
  }
  bytes(): Uint8Array {
    return writeWorkbook(this.sheets.map((s) => { const [head, ...rows] = s.rows.map((r) => Array.from(r.cells, (c): Cell => c?.text ?? '')); return { name: s.name, head: head as string[], rows } }))
  }
}
const total = (s: { counts: { create: number; update: number }[] }): number => s.counts.reduce((n, c) => n + c.create + c.update, 0)

/** すべての種類の資産を持つプロジェクト */
const setup = async () => {
  const x = await w.setup()
  const { p, envId, op } = x
  const d = p.designer
  const proc = await x.spec('procedure', [column('who', { sensitive: true }), column('qty', { type: 'number' })], [x.order('place', ref('input.who'))])
  const folder = (await d.post(`${p.base}/folders`, { kind: 'scenario', parentId: null, name: '受注' })).body.id as string
  const columns = [column('customer', { title: '得意先' }), column('secret', { title: '暗証', sensitive: true }), column('amount', { title: '金額', type: 'number', role: 'expected' }), column('kind', { title: '区分', type: 'select', options: ['通常', '特急'] })]
  const spec = await x.spec('scenario', columns, [
    x.order('order', ref('input.customer'), { assertions: [check('番号がある', { op: 'isNotNull', actual: ref('steps.order.orderId') }), check('複合', { all: [eq('steps.order.orderId', constant(text('=1+1'))), { not: { op: 'isEmpty', actual: ref('steps.order.orderId') } }] })] }),
    { key: 'call', name: '手順を呼ぶ', kind: 'procedure', procedureId: proc.id, inputs: { who: ref('input.secret'), qty: constant(num('3')) }, assertions: [] },
    { key: 'judge', name: '分岐', kind: 'branch', cases: [{ branch: 'big', when: { op: 'gt', actual: ref('expected.amount'), expected: constant(num('100')) } }], otherwise: 'small', assertions: [] },
    { key: 'look', name: '目で見る', kind: 'manual', instruction: '画面を見る', requireComment: false, after: [{ key: 'judge', branch: 'big' }], day: 2, assertions: [] },
  ])
  expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
  const head = (await p.viewer.get(spec.base)).body
  await d.patch(spec.base, head.version, { code: 'SC-1', name: '受注の流れ', folderId: folder, tags: ['重要'], description: '説明\n2行目' })
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  const values = [{ customer: text('＝特殊"文字'), secret: text('pass-123'), amount: num('1200.50') }, { customer: { k: 'null' }, kind: text('特急') }, { customer: { k: 'ref', path: 'shared.cust.A.code' } }]
  expect((await d.batch(`${spec.base}/cases/batchUpdate`, { creates: ids.map((id, i) => ({ id, afterId: ids[i - 1] ?? null, code: `C${i + 1}`, name: `=名前${i + 1}`, tags: ['a', 'b'], values: values[i] })) })).status).toBe(200)
  const set = (await d.post(`${p.base}/shared-data`, { code: 'cust', name: '得意先' })).body.id as string
  const set2 = await d.patch(`${p.base}/shared-data/${set}`, 1, { columns: [{ key: 'code', title: 'コード', type: 'text', required: true, sensitive: false }, { key: 'pin', title: '暗証', type: 'text', required: false, sensitive: true }] })
  expect(set2.status, JSON.stringify(set2.body)).toBe(200)
  const rows = await d.batch(`${p.base}/shared-data/${set}/rows/batchUpdate`, { creates: [{ id: randomUUID(), key: 'A', environmentId: null, values: { code: text('001'), pin: text('9999') } }, { id: randomUUID(), key: 'A', environmentId: envId, values: { code: text('ST1') } }] })
  expect(rows.status, JSON.stringify(rows.body)).toBe(200)
  const [r1, r2, cond] = [randomUUID(), randomUUID(), randomUUID()]
  expect((await d.batch(`${p.base}/requirements/batchUpdate`, { creates: [{ id: r1, code: 'R1', title: '親', body: '', parentId: null, excludedReason: null }, { id: r2, code: 'R2', title: '子', body: '本文', parentId: r1, excludedReason: null }] })).status).toBe(200)
  expect((await d.batch(`${p.base}/conditions/batchUpdate`, { creates: [{ id: cond, code: 'K1', title: '観点', technique: null, requirementId: r2, specId: spec.id, excludedReason: null }] })).status).toBe(200)
  expect((await d.post(`${p.base}/conditions/links`, { conditionIds: [cond], caseIds: [ids[0]], linked: true })).status).toBeLessThan(300)
  const suite = (await d.post(`${p.base}/suites`, { code: 'S1', name: '回帰' })).body.id as string
  expect((await d.post(`${p.base}/suites/${suite}/items/batchUpdate`, { addSpecIds: [spec.id], addCaseIds: [ids[1]], removeIds: [] })).status).toBeLessThan(300)
  const plan = (await d.post(`${p.base}/plans`, { code: 'P1', name: '第1回', environmentId: envId, targetBuild: '1.0', maxConcurrency: 3, startsOn: '2027-01-04', endsOn: '2027-01-08' })).body.id as string
  expect((await d.post(`${p.base}/plans/${plan}/items/batchUpdate`, { addCaseIds: [ids[0]], addSpecIds: [], addSuiteIds: [], removeCaseIds: [] })).status).toBeLessThan(300)
  const sch = await d.post(`${p.base}/plans/${plan}/items/schedule`, { caseIds: [ids[0]], assigneeId: p.executor.userId, plannedOn: '2027-01-05' })
  expect(sch.status, JSON.stringify(sch.body)).toBeLessThan(300)
  return { ...x, more: x.spec, spec, proc, ids, plan, suite, op, set }
}
const caseRows = async (p: TestProject, base: string) => {
  const ids = (await p.viewer.post(`${base}/cases/query`, {})).body.items.map((c: { id: string }) => c.id)
  return (await p.viewer.post(`${base}/cases/batchGet`, { ids })).body.items as { id: string; code: string; name: string; version: number; values: Record<string, unknown> }[]
}

describe('資産の往復', () => {
  let x: Awaited<ReturnType<typeof setup>>
  beforeAll(async () => { x = await setup() })

  it('出力して、そのまま取り込んでも、何も変わらない（Excel・JSON）', async () => {
    const { p } = x
    const xlsx = await send(p.designer, p.base, await bytesOf(p.viewer, `${p.base}/export?format=xlsx`))
    expect(xlsx.status, JSON.stringify(xlsx.body)).toBe(200)
    expect(xlsx.body.summary.changes).toEqual([])
    expect(total(xlsx.body.summary)).toBe(0)
    expect(xlsx.body.summary.counts.map((c: { kind: string }) => c.kind).sort()).toEqual(['case', 'condition', 'definition', 'link', 'plan', 'requirement', 'shared', 'sharedRow', 'spec', 'suite'])
    const json = await p.designer.post(`${p.base}/imports`, (await p.viewer.get(`${p.base}/export?format=json`)).body)
    expect(json.status, JSON.stringify(json.body)).toBe(200)
    expect(json.body.summary.changes).toEqual([])
  })

  it('機密の値を、どの形式にも含めない', async () => {
    const { p } = x
    const json = JSON.stringify((await p.designer.get(`${p.base}/export?format=json`)).body)
    const book = JSON.stringify((await Book.of(p.designer, `${p.base}/export?format=xlsx`)).sheets)
    for (const s of ['pass-123', '9999']) { expect(json).not.toContain(s); expect(book).not.toContain(s) }
  })

  it('直したところだけを、確かめてから反映する。行を消しても、ケースは消えない', async () => {
    const { p, spec, ids } = x
    const book = (await Book.of(p.viewer, `${p.base}/export`)).edit('SC-1', (rows, col) => {
      rows[1]![col('customer')] = '新しい得意先'
      const copy = [...rows[1]!]; copy[col('code')] = 'C9'; copy[col('変更不可 [_id]')] = ''; copy[col('変更不可 [_version]')] = ''; copy[col('kind')] = '通常'
      rows.splice(2, 1)
      rows.push(copy)
    }).edit('要求', (rows, col) => { rows[2]![col('題名')] = '子（改）' })
    const before = await caseRows(p, spec.base)
    const r = await send(p.designer, p.base, book.bytes())
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.summary.changes).toHaveLength(3)
    expect(r.body.summary.changes[0]).toMatchObject({ kind: 'case', action: 'update', code: 'SC-1 / C1', at: 'SC-1 2行目', fields: [{ label: '得意先', before: '＝特殊"文字', after: '新しい得意先' }] })
    expect(await caseRows(p, spec.base)).toEqual(before)

    expect((await p.admin.post(`${p.base}/imports/${r.body.id}/apply`)).status).toBe(404)
    const done = await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    const after = await caseRows(p, spec.base)
    expect(after.map((c) => c.code)).toEqual(['C1', 'C2', 'C3', 'C9'])
    expect(after[0]!.values.customer).toEqual(text('新しい得意先'))
    expect(after[1]).toEqual(before[1])
    const [kept] = await w.sql('select values from test_case where id = $1', [ids[0]])
    expect(kept.values.secret).toEqual(text('pass-123'))
    // 応答を受け取れずに押し直しても、二重に反映しない
    expect((await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)).body).toEqual(done.body)
    expect(await caseRows(p, spec.base)).toHaveLength(4)
    const [job] = await w.sql('select plan from import_job where id = $1', [r.body.id])
    expect(Object.keys(job.plan)).toEqual(['summary'])
  })

  it('確かめた後に他の人が直していたら、何も反映しない', async () => {
    const { p, spec } = x
    const book = (await Book.of(p.viewer, `${p.base}/export`)).edit('SC-1', (rows, col) => { rows[1]![col('name')] = '取込の名前'; rows[2]![col('name')] = '取込の名前2' })
    const r = await send(p.designer, p.base, book.bytes())
    const [c1] = await caseRows(p, spec.base)
    await p.designer.batch(`${spec.base}/cases/batchUpdate`, { updates: [{ id: c1!.id, version: c1!.version, name: '他の人の名前' }] })
    const done = await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)
    expect(done.status).toBe(409)
    expect((await caseRows(p, spec.base)).map((c) => c.name).slice(0, 2)).toEqual(['他の人の名前', '=名前2'])
    // 選び直すと、出力した後の変更であることが分かる
    const again = await send(p.designer, p.base, book.bytes())
    expect(again.body.summary.stale).toBe(1)
    expect(again.body.summary.changes[0]).toMatchObject({ stale: true, fields: [{ before: '他の人の名前', after: '取込の名前' }] })
  })

  it('手順を直せる。書かれていない工程と検証は残す', async () => {
    const { p, spec } = x
    const now = (await p.viewer.get(spec.base)).body
    const book = (await Book.of(p.viewer, `${p.base}/export`))
      .edit('手順', (rows, col) => { const i = rows.findIndex((r) => r[col('工程')] === 'order'); rows[i]![col('名称')] = '受注する'; const j = rows.findIndex((r) => r[col('工程')] === 'look'); rows.splice(j, 1) })
      .edit('手順の入力', (rows, col) => { rows.find((r) => r[col('項目')] === 'qty')![col('値')] = '5' })
      .edit('検証', (rows) => { rows.splice(1, 1) })
    const r = await send(p.designer, p.base, book.bytes())
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.summary.changes).toMatchObject([{ kind: 'definition', code: 'SC-1', fields: [{ label: '工程 order name', before: 'order', after: '受注する' }, { label: '工程 call inputs.qty', before: '3', after: '5' }] }])
    expect(r.body.summary.notes.join()).toContain('工程（look）')
    expect((await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)).status).toBe(200)
    const next = (await p.viewer.get(spec.base)).body
    expect(next.steps).toEqual(now.steps.map((s: { key: string; inputs: object }) => (s.key === 'order' ? { ...s, name: '受注する' } : s.key === 'call' ? { ...s, inputs: { ...s.inputs, qty: constant(num('5')) } } : s)))
  })

  it('誤りは、場所を付けてまとめて返し、何も変えない', async () => {
    const { p, spec } = x
    const before = await caseRows(p, spec.base)
    const book = (await Book.of(p.viewer, `${p.base}/export`))
      .edit('手順', (rows, col) => { rows.find((r) => r[col('工程')] === 'order')![col('操作・共通手順')] = 'sales:scenario:nai' })
      .edit('要求', (rows, col) => { rows[1]![col('親の要求')] = 'R2' })
      .edit('観点のケース', (rows, col) => { rows[1]![col('ケースID')] = 'C77' })
      .edit('計画のケース', (rows, col) => { rows[1]![col('担当')] = '知らない人' })
      .edit('SC-1', (rows, col) => { rows[2]![col('code')] = 'C1' })
    const r = await send(p.designer, p.base, book.bytes())
    expect(r.status).toBe(400)
    const text = r.body.error.issues.map((i: { path: string; message: string }) => `${i.path}: ${i.message}`).join('\n')
    for (const s of ['操作 sales:scenario:nai が', '要求 2行目', '観点のケース 2行目: 仕様 SC-1 に、ケース C77', '計画のケース 2行目: 担当「知らない人」', 'SC-1 3行目']) expect(text).toContain(s)
    expect(await caseRows(p, spec.base)).toEqual(before)

    const formula = new Book((await Book.of(p.viewer, `${p.base}/export`)).sheets)
    const bytes = formula.bytes()
    expect((await send(p.designer, p.base, bytes.slice(0, 100))).status).toBe(400)
    expect((await send(p.designer, p.base, new TextEncoder().encode('a,b'))).status).toBe(400)
  })

  it('別のプロジェクトへ移せる。伏せた値は未設定になり、知らせる', async () => {
    const from = x
    const to = await w.setup()
    await w.h.join(to.p.id, from.p.executor.userId, 'executor')
    const bytes = await bytesOf(from.p.viewer, `${from.p.base}/export`)
    const r = await send(to.p.designer, to.p.base, bytes)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.summary.notes.join()).toContain('未設定になります')
    const done = await to.p.designer.post(`${to.p.base}/imports/${r.body.id}/apply`)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    // 移した先の出力は、元の出力と、内部のIDと版を除いて同じ
    const strip = (b: unknown): unknown => JSON.parse(JSON.stringify(b, (k, v: unknown) => (['id', 'version', 'keep', 'exportedAt', 'project'].includes(k) ? undefined : v)))
    const [a, b] = await Promise.all([from, to].map(async (o) => strip((await o.p.viewer.get(`${o.p.base}/export?format=json`)).body) as { specs: { code: string; steps: { inputs?: object }[] }[] }))
    expect(b).toEqual(a)
    // 続けて取り込んでも、増えない
    expect(total((await send(to.p.designer, to.p.base, bytes)).body.summary)).toBe(0)
  })

  it('出力は閲覧者、取込は設計者から。他のプロジェクトの取込は反映できない', async () => {
    const { p } = x
    const bytes = await bytesOf(p.viewer, `${p.base}/export?sections=requirements`)
    for (const who of [p.viewer, p.executor]) expect((await send(who, p.base, bytes)).status).toBe(403)
    expect((await send(p.outsider, p.base, bytes)).status).toBe(404)
    // 取り込めない人のファイルは、中身を読む前に断る
    expect((await send(p.outsider, p.base, new Uint8Array([1]))).status).toBe(404)
    expect((await send(p.viewer, p.base, new Uint8Array([1]))).status).toBe(403)
    expect((await p.outsider.get(`${p.base}/export`)).status).toBe(404)
    const { body } = await send(p.designer, p.base, bytes)
    const other = await w.setup()
    await w.h.join(other.p.id, p.designer.userId, 'designer')
    expect((await p.designer.post(`${other.p.base}/imports/${body.id}/apply`)).status).toBe(404)
  })
})

describe('レビューで見つかった誤り', () => {
  const roundTrip = async (p: TestProject) => {
    const r = await send(p.designer, p.base, await bytesOf(p.viewer, `${p.base}/export`))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const j = await p.designer.post(`${p.base}/imports`, (await p.viewer.get(`${p.base}/export?format=json`)).body)
    expect(j.status, JSON.stringify(j.body)).toBe(200)
    return [r.body.summary.changes, j.body.summary.changes]
  }
  const patchSpec = async (p: TestProject, base: string, body: object) => { const r = await p.designer.patch(base, (await p.viewer.get(base)).body.version, body); expect(r.status, JSON.stringify(r.body)).toBeLessThan(300) }

  it('機密を外して取り込んでも、値を失わず、見せもしない', async () => {
    const { p, spec, ids, set } = await setup()
    const open = (rows: string[][], col: (h: string) => number, key: string) => { rows.find((r) => r[col('参照名')] === key)![col('機密')] = 'いいえ' }
    const book = (await Book.of(p.designer, `${p.base}/export`)).edit('列', (rows, col) => open(rows, col, 'secret')).edit('共通データの列', (rows, col) => open(rows, col, 'pin'))
      .edit('SC-1', (rows, col) => { rows[2]![col('secret')] = 'new-secret' })
    const r = await send(p.designer, p.base, book.bytes())
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(JSON.stringify(r.body)).not.toMatch(/pass-123|9999|new-secret/)
    const done = await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect((await w.sql('select values from test_case where id = any($1) order by position', [ids.slice(0, 2)])).map((c) => c.values.secret)).toEqual([text('pass-123'), text('new-secret')])
    expect(JSON.stringify(await w.sql('select values from shared_data_row where set_id = $1', [set]))).toContain('9999')
    expect((await p.viewer.get(spec.base)).body.columns.find((c: { key: string }) => c.key === 'secret').sensitive).toBe(false)
  })

  it('値の種類だけの変更と、並行に始める指定も、変更として示す', async () => {
    const { p } = await setup()
    const fields = async (name: string, work: (rows: string[][], col: (h: string) => number) => void) => {
      const r = await send(p.designer, p.base, (await Book.of(p.viewer, `${p.base}/export`)).edit(name, work).bytes())
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      return r.body.summary.changes.flatMap((c: { fields: object[] }) => c.fields)
    }
    expect(await fields('手順の入力', (rows, col) => { rows.find((r) => r[col('項目')] === 'qty')![col('値の種類')] = '文字' })).toEqual([{ label: '工程 call inputs qty の種類', before: '数値', after: '文字' }])
    expect(await fields('手順', (rows, col) => { rows.find((r) => r[col('工程')] === 'call')![col('先に終わる工程')] = '（最初から始める）' })).toMatchObject([{ label: '工程 call after' }])
  })

  it('確かめた後の、伏せた値と計画の担当の変更を検出する。古いファイルの担当には印を付ける', async () => {
    const { p, spec, ids, plan } = await setup()
    const book = (await Book.of(p.designer, `${p.base}/export`)).edit('SC-1', (rows, col) => { rows[1]![col('secret')] = 'from-file' })
    const r = await send(p.designer, p.base, book.bytes())
    const [c] = await caseRows(p, spec.base)
    expect((await p.designer.batch(`${spec.base}/cases/batchUpdate`, { updates: [{ id: c!.id, version: c!.version, values: { secret: text('ui-newer') } }] })).status).toBe(200)
    expect((await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)).status).toBe(409)
    expect((await w.sql('select values from test_case where id = $1', [c!.id]))[0].values.secret).toEqual(text('ui-newer'))

    const old = await bytesOf(p.viewer, `${p.base}/export`)
    const schedule = (body: object) => p.designer.post(`${p.base}/plans/${plan}/items/schedule`, { caseIds: [ids[0]], ...body })
    await schedule({ assigneeId: null, plannedOn: '2027-02-01' })
    const q = await send(p.designer, p.base, old)
    expect(q.body.summary).toMatchObject({ stale: 1, changes: [{ kind: 'plan', stale: true, fields: [{ label: '担当・予定日' }, { label: 'C1 の担当・予定日', before: '担当なし / 2027-02-01', after: expect.stringContaining('/ 2027-01-05') }] }] })
    await schedule({ plannedOn: '2027-03-01' })
    expect((await p.designer.post(`${p.base}/imports/${q.body.id}/apply`)).status).toBe(409)
    expect((await p.viewer.get(`${p.base}/plans/${plan}/items`)).body.items[0]).toMatchObject({ assignee: null, plannedOn: '2027-03-01' })
  })

  it('計画の、同時に動かす操作の数を、Excel で変えられる。列のない以前のファイルでは変えない', async () => {
    const { p, plan } = await setup()
    const TITLE = '同時に動かす操作の数'
    const set = async (v: string) => send(p.designer, p.base, (await Book.of(p.viewer, `${p.base}/export`)).edit('計画', (rows, col) => { rows[1]![col(TITLE)] = v }).bytes())
    const now = async () => (await p.viewer.get(`${p.base}/plans`)).body.items.find((i: { id: string }) => i.id === plan).maxConcurrency
    const r = await set('5')
    expect(r.body.summary.changes).toMatchObject([{ kind: 'plan', action: 'update', fields: [{ label: TITLE, before: '3', after: '5' }] }])
    expect((await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)).status).toBe(200)
    expect(await now()).toBe(5)
    for (const bad of ['0', '101', '1.5', '多め']) expect((await set(bad)).status, bad).toBe(400)
    const old = (await Book.of(p.viewer, `${p.base}/export`)).edit('計画', (rows, col) => { const at = col(TITLE); for (const row of rows) row.splice(at, 1) })
    expect((await send(p.designer, p.base, old.bytes())).body.summary.changes).toEqual([])
    const blank = await set('')
    expect((await p.designer.post(`${p.base}/imports/${blank.body.id}/apply`)).status).toBe(200)
    expect(await now()).toBeNull()
  })

  it('記号や空白を含む名前、決まりのシートと同じ仕様ID、保管済みの仕様との結び付きも、往復で変わらない', async () => {
    const x = await setup()
    const { p, spec } = x
    const folder = (await p.designer.post(`${p.base}/folders`, { kind: 'scenario', parentId: null, name: 'A>B' })).body.id
    await patchSpec(p, spec.base, { code: '仕様', folderId: folder, tags: ['a,b', ' c'] })
    expect((await p.designer.batch(`${spec.base}/cases/batchUpdate`, { creates: [{ id: randomUUID(), afterId: null, code: ' X1 ', name: 'n', values: {} }] })).status).toBe(200)
    await x.more('integration', [column('k', { type: 'select', options: [' A', 'B'] })], [])
    const gone = await x.more('integration', [], [])
    expect((await p.designer.batch(`${p.base}/conditions/batchUpdate`, { creates: [{ id: randomUUID(), code: 'K2', title: 't', technique: null, requirementId: null, specId: gone.id, excludedReason: null }] })).status).toBe(200)
    await patchSpec(p, gone.base, { archived: true })
    expect(await roundTrip(p)).toEqual([[], []])
    const only = await send(p.designer, p.base, await bytesOf(p.viewer, `${p.base}/export?sections=cases`))
    expect(only.status, JSON.stringify(only.body)).toBe(200)
    expect(only.body.summary.changes).toEqual([])
  })

  it('番号の重なる検証を、上書きせずに知らせる', async () => {
    const { p } = await setup()
    const book = (await Book.of(p.viewer, `${p.base}/export`)).edit('検証', (rows) => { rows.splice(2, 0, [...rows[1]!]) })
    const r = await send(p.designer, p.base, book.bytes())
    expect(r.status).toBe(400)
    expect(JSON.stringify(r.body)).toContain('重複しています。複写して追加するときは、番号を空に')
  })

  it('多くの仕様を選んでも出力でき、大きすぎる表はすぐに拒否する', async () => {
    const { p, spec } = await setup()
    const many = await p.viewer.post(`${p.base}/export`, { format: 'json', specIds: [spec.id, ...Array.from({ length: 1000 }, () => randomUUID())] })
    expect(many.status, JSON.stringify(many.body).slice(0, 300)).toBe(200)
    const wide = (name: string) => ({ name, head: ['ケースID', ...Array.from({ length: 999 }, (_, i) => `h${i}`)], rows: Array.from({ length: 5000 }, () => ['1']) })
    const at = Date.now()
    const r = await send(p.designer, p.base, writeWorkbook([wide('a'), wide('b')]))
    expect(r.status).toBe(400)
    expect(JSON.stringify(r.body)).toContain('表が大きすぎます')
    expect(Date.now() - at).toBeLessThan(5000)
  })

  it('同じ取込で追加する共通手順への差し替えを反映できる。内部のIDは見せない', async () => {
    const { p, proc } = await setup()
    const bundle = (await p.viewer.get(`${p.base}/export?format=json&sections=specs`)).body
    const procCode = (await p.viewer.get(proc.base)).body.code
    const old = bundle.specs.find((s: { code: string }) => s.code === procCode)
    const main = bundle.specs.find((s: { code: string }) => s.code === 'SC-1')
    main.steps.find((s: { key: string }) => s.key === 'call').procedureId = 'NEWP'
    bundle.specs = [{ ...old, id: undefined, version: undefined, code: 'NEWP', name: '新しい手順' }, main]
    const r = await p.designer.post(`${p.base}/imports`, bundle)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.summary.changes.find((c: { code: string; kind: string }) => c.kind === 'definition' && c.code === 'SC-1').fields).toEqual([{ label: '工程 call procedureId', before: procCode, after: 'NEWP' }])
    const done = await p.designer.post(`${p.base}/imports/${r.body.id}/apply`)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
  })

  it('古いファイルで他の人の手順を上書きするときは、印を付ける', async () => {
    const { p, spec } = await setup()
    const old = await bytesOf(p.viewer, `${p.base}/export`)
    const now = (await p.viewer.get(spec.base)).body
    const steps = now.steps.map((s: { key: string; assertions: object[] }) => (s.key === 'order' ? { ...s, assertions: [check('他の人の検証', { op: 'isNotNull', actual: ref('steps.order.orderId') }), ...s.assertions] } : s))
    expect((await p.designer.put(`${spec.base}/definition`, { columns: now.columns, steps }, now.version)).status).toBe(200)
    const r = await send(p.designer, p.base, old)
    expect(r.body.summary).toMatchObject({ stale: 1, changes: [{ kind: 'definition', stale: true }] })
  })

  it('長すぎる選択肢と、空白だけの選択肢も、往復で変わらない', async () => {
    const x = await setup()
    await x.more('integration', [column('k', { type: 'select', options: Array.from({ length: 200 }, (_, i) => `${i}`.padEnd(190, 'x')) }), column('m', { type: 'select', options: ['A', ' '] })], [])
    expect(await roundTrip(x.p)).toEqual([[], []])
  })
})
