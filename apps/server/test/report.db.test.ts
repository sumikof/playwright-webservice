import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileArtifactStore } from '../src/artifact-store.js'
import { createLogger } from '../src/logger.js'
import { fetchArtifacts } from '../src/run/artifacts.js'
import { safeName } from '../src/service/transfer/evidence.js'
import { readWorkbook } from '../src/xlsx/read.js'
import { type Client, settings } from './harness.js'
import { check, column, createScenarioWorld, ref, text } from './scenario-fixture.js'

let w: Awaited<ReturnType<typeof createScenarioWorld>>
let dir: string
beforeAll(async () => {
  w = await createScenarioWorld()
  dir = await mkdtemp(join(tmpdir(), 'pws-report-'))
  settings.artifacts = new FileArtifactStore(dir)
})
afterAll(async () => { settings.artifacts = undefined; await rm(dir, { recursive: true, force: true }); await w.close() })

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('image')])
const bytesOf = async (who: Client, path: string): Promise<Uint8Array> => {
  const res = await w.h.app.request(path, { headers: { cookie: who.cookie } })
  expect(res.status).toBe(200)
  return new Uint8Array(await res.arrayBuffer())
}
const table = async (bytes: Uint8Array, name: string): Promise<Record<string, string>[]> => {
  const [head, ...rows] = (await readWorkbook(bytes)).find((s) => s.name === name)!.rows
  return rows.map((r) => Object.fromEntries(head!.cells.map((h, i) => [h!.text, r.cells[i]?.text ?? ''])))
}

describe('計画の報告書と証跡', () => {
  const setup = async () => {
    w.api.files.set('failure.png', PNG).set('trace.zip', Buffer.from('PK\u0003\u0004trace', 'latin1'))
    const s = await w.setup()
    const { p } = s
    const spec = await s.spec('integration', [column('customer'), column('memo', { sensitive: true })], [s.order('order', ref('input.customer'), { assertions: [check('番号がある', { op: 'isNotNull', actual: ref('steps.order.orderId') })] })])
    const ids = [await spec.addCase({ customer: text('A') }), await spec.addCase({ customer: text('CRASH'), memo: text('himitsu') }), await spec.addCase({ customer: text('B') })]
    const plan = (await p.designer.post(`${p.base}/plans`, { code: 'P-1', name: '第1回', environmentId: s.envId, targetBuild: null, startsOn: null, endsOn: null })).body.id as string
    const base = `${p.base}/plans/${plan}`
    await p.designer.post(`${base}/items/batchUpdate`, { addCaseIds: ids, addSpecIds: [], addSuiteIds: [], removeCaseIds: [] })
    expect((await p.designer.raw('POST', `${base}/freeze`, undefined, { 'if-match': '"1"' })).status).toBe(200)
    const run = async (caseIds: string[]) => { const r = await p.executor.batch(`${base}/run`, { caseIds, fresh: false }); expect(r.status, JSON.stringify(r.body)).toBeLessThan(300); await w.drain(); await fetchArtifacts({ db: w.t.db, settings }, createLogger('silent', 'test')) }
    return { ...s, base, ids, run, spec }
  }

  it('再実行しても1ケースは1件と数え、失敗の原因と再テストを残す。機密の値は含めない', async () => {
    const s = await setup()
    await s.run(s.ids.slice(0, 2))
    await s.run([s.ids[1]!])
    const items = (await s.p.viewer.get(`${s.base}/items`)).body.items as { caseId: string; attemptId: string }[]
    const attemptId = items.find((i) => i.caseId === s.ids[1])!.attemptId
    expect((await s.p.executor.post(`${s.p.base}/attempts/failure-notes`, { attemptIds: [attemptId], cause: 'product_defect', ticketId: 'BUG-1', ticketUrl: null, comment: '=調査済み' })).status).toBeLessThan(300)

    const bytes = await bytesOf(s.p.viewer, `${s.base}/report`)
    const summary = Object.fromEntries((await table(bytes, '概要')).map((r) => [r.項目, r.内容]))
    expect(summary).toMatchObject({ 対象のケース: '3', 実行: '66.6%（2 / 3）', 最新の成功: '50%（1 / 2）', 試行: '3', 未実行: '1' })
    const cases = await table(bytes, 'ケース結果')
    expect(cases.map((r) => r.結果).sort()).toEqual(['ERROR', 'PASS', '未実行'])
    expect(cases.find((r) => r.結果 === 'ERROR')).toMatchObject({ 試行: '2', 原因: '製品の不具合', 障害票: 'BUG-1', 失敗の箇所と理由: expect.stringContaining('画面が見つかりません') })
    expect(await table(bytes, '再テスト')).toHaveLength(2)
    expect((await table(bytes, '失敗の原因')).map((r) => r.メモ).sort()).toEqual(['', '=調査済み'])
    expect(await table(bytes, '証跡一覧')).toHaveLength(4)
    expect(JSON.stringify(await readWorkbook(bytes))).not.toContain('himitsu')
    expect((await s.p.outsider.get(`${s.base}/report`)).status).toBe(404)
    // 実行した後に機密へ変えた列の値は、理由の中にあっても伏せる
    await w.sql(`update step_execution set error = '{"message": "CRASH の登録に失敗"}' where project_id = $1 and verdict = 'ERROR'`, [s.p.id])
    const reasons = async () => (await table(await bytesOf(s.p.viewer, `${s.base}/report`), '失敗の原因')).map((r) => r.失敗の箇所と理由).join()
    expect(await reasons()).toContain('CRASH の登録')
    await w.sql(`update spec_column set sensitive = true where key = 'customer' and spec_id in (select id from test_spec where project_id = $1)`, [s.p.id])
    expect(await reasons()).toContain('＊＊＊ の登録')
    expect(await reasons()).not.toContain('CRASH')
  })

  it('新しい実行で数え直しても、試行の番号を重ねず、証跡の最新は1つにする。未実行の仕様IDも示す', async () => {
    const s = await setup()
    await s.run([s.ids[1]!])
    expect((await s.p.executor.batch(`${s.base}/run`, { caseIds: [s.ids[1]], fresh: true })).status).toBeLessThan(300)
    await w.drain(); await fetchArtifacts({ db: w.t.db, settings }, createLogger('silent', 'test'))
    const bytes = await bytesOf(s.p.viewer, `${s.base}/report`)
    const again = await table(bytes, '再テスト')
    expect(new Set(again.map((r) => r.試行)).size).toBe(2)
    const cases = await table(bytes, 'ケース結果')
    expect(cases.every((r) => r.仕様ID !== '')).toBe(true)
    const names = Object.keys(unzipSync(await bytesOf(s.p.viewer, `${s.base}/evidence`))).filter((n) => n.endsWith('.png'))
    const all = Object.keys(unzipSync(await bytesOf(s.p.viewer, `${s.base}/evidence?all=true`))).filter((n) => n.endsWith('.png'))
    expect([names.length, all.length]).toEqual([1, 2])
  })

  it('証跡を1つのZIPにする。Trace は設計者以上だけが含められ、監査に残る', async () => {
    const s = await setup()
    await s.run([s.ids[1]!])
    await s.run([s.ids[1]!])
    const open = async (who: Client, q = '') => unzipSync(await bytesOf(who, `${s.base}/evidence${q}`))
    const mine = await open(s.p.viewer)
    expect(Object.keys(mine)).toEqual([expect.stringMatching(/^[\w-]+\/IDなし\/試行2\/order_failure\.png$/), '証跡一覧.xlsx'])
    expect(Buffer.from(Object.values(mine)[0]!)).toEqual(PNG)
    const list = await table(mine['証跡一覧.xlsx']!, '証跡一覧')
    expect(list.map((r) => r.ZIPへの収録)).toEqual(['収録', expect.stringContaining('設計者以上')])
    expect(list[0]!.ZIPの中の場所).toBe(Object.keys(mine)[0])

    expect((await s.p.executor.get(`${s.base}/evidence?restricted=true`)).status).toBe(403)
    expect(Object.keys(await open(s.p.designer, '?restricted=true&all=true'))).toHaveLength(5)
    expect(await w.sql(`select detail from audit_log where action = 'plan.export_evidence' and project_id = $1 order by at`, [s.p.id])).toMatchObject([{ detail: { files: 1, restricted: 0 } }, { detail: { files: 4, restricted: 2 } }])

    await rm(dir, { recursive: true })
    const gone = await open(s.p.viewer)
    expect(Object.keys(gone)).toEqual(['証跡一覧.xlsx'])
    expect((await table(gone['証跡一覧.xlsx']!, '証跡一覧'))[0]!.ZIPへの収録).toBe('保存先にファイルがない')
    await s.p.designer.post(`${s.base}/items/batchUpdate`, { addCaseIds: [], addSpecIds: [], addSuiteIds: [], removeCaseIds: [s.ids[1]!] })
    expect((await s.p.viewer.get(`${s.base}/evidence`)).status).toBe(409)
  })

  it('ZIPの中の名前に、経路や、開けない名前を残さない', () => {
    expect(['../../etc/passwd', 'C:\\a', 'con', 'nul.txt', 'a\u0000b', '', '..', 'x. ', `${'長'.repeat(60)}.png`, 'a\u202Egnp.exe'].map((n) => safeName(n))).toEqual(['.._.._etc_passwd', 'C__a', '_con', '_nul.txt', 'a_b', '_', '_', 'x', `${'長'.repeat(40)}.png`, 'a_gnp.exe'])
  })
})
