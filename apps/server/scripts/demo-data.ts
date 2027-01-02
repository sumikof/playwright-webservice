import { randomUUID } from 'node:crypto'
import type { CellValue, ColumnDef, Values } from '@pws/shared'
import type { Ctx } from '../src/service/context.js'
import { createCalendar } from '../src/service/calendars.js'
import { listOperations, updateEnvironment } from '../src/service/environments.js'
import { putSource, recordState } from '../src/service/state.js'
import type { Db } from '../src/db/client.js'
import { applyCaseBatch, updateCases } from '../src/service/cases.js'
import { createSpec, definitionHash, saveDefinition } from '../src/service/specs.js'
import * as s from '../src/db/schema/index.js'

/** 画面の確認と性能測定に使う架空のデータ */
const col = (key: string, title: string, type: ColumnDef['type'], role: ColumnDef['role'], o: Partial<ColumnDef> = {}): ColumnDef => ({ key, title, type, role, required: false, sensitive: false, ...o })
export const ORDER_COLUMNS: ColumnDef[] = [
  col('view', '観点', 'select', 'attribute', { options: ['下限外', '下限', '上限', '上限外', '必須', '文字種', '相関', '正常'] }),
  col('customer', '得意先コード', 'text', 'input', { required: true }), col('item', '商品コード', 'text', 'input'), col('qty', '数量', 'number', 'input'),
  col('price', '単価', 'number', 'input'), col('due', '納期', 'date', 'input'), col('priority', '区分', 'select', 'input', { options: ['通常', '至急'] }), col('remark', '摘要', 'text', 'input'),
  col('expCode', '期待メッセージ', 'text', 'expected'), col('expRows', 'DB登録件数', 'number', 'expected'), col('expQty', 'DB数量', 'number', 'expected'), col('expAmount', 'DB金額', 'number', 'expected'),
  ...Array.from({ length: 12 }, (_, i) => col(`opt${i + 1}`, `拡張入力${i + 1}`, i % 4 === 3 ? 'boolean' : i % 3 === 1 ? 'number' : 'text', 'input')),
  ...Array.from({ length: 10 }, (_, i) => col(`exp${i + 1}`, `拡張期待${i + 1}`, i % 3 === 1 ? 'number' : 'text', 'expected')),
]

const t = (v: string): CellValue => ({ k: 'text', v })
const n = (v: number): CellValue => ({ k: 'number', v: String(v) })
const UNSET: CellValue = { k: 'unset' }

const PATTERNS: { qty: CellValue; view: string; name: string; msg: CellValue; rows: number }[] = [
  { qty: n(0), view: '下限外', name: '数量が下限未満', msg: t('E-QTY-RANGE'), rows: 0 },
  { qty: n(1), view: '下限', name: '数量が下限', msg: UNSET, rows: 1 },
  { qty: n(999), view: '上限', name: '数量が上限', msg: UNSET, rows: 1 },
  { qty: n(1000), view: '上限外', name: '数量が上限超過', msg: t('E-QTY-RANGE'), rows: 0 },
  { qty: UNSET, view: '必須', name: '数量が未入力', msg: t('E-QTY-REQUIRED'), rows: 0 },
]


function orderCells(i: number): Values {
  const p = PATTERNS[i % PATTERNS.length]!
  const price = 100 + ((i * 37) % 900)
  const qty = p.qty.k === 'number' ? Number(p.qty.v) : 0
  const cells: Record<string, CellValue> = {
    code: t(`Q${String(i + 1).padStart(5, '0')}`),
    name: t(`${p.name}（商品${(i % 40) + 1}）`),
    view: t(p.view),
    customer: i % 7 === 0 ? { k: 'ref', path: 'shared.customer.A.code' } : t(String(1000 + (i % 500)).padStart(8, '0')),
    item: t(`P-${String((i % 40) + 1).padStart(4, '0')}`),
    qty: p.qty,
    price: n(price),
    due: { k: 'date', v: `2027-01-${String((i % 28) + 1).padStart(2, '0')}` },
    priority: t(i % 6 === 0 ? '至急' : '通常'),
    remark: i % 9 === 0 ? { k: 'null' } : i % 5 === 0 ? t('') : t(i % 11 === 0 ? '全角カナ・長文の摘要を含む受注。納品先の指定あり、分納不可' : '定期'),
    expCode: p.msg,
    expRows: n(p.rows),
    expQty: p.rows ? p.qty : UNSET,
    expAmount: p.rows ? n(price * qty) : UNSET,
  }
  for (let k = 1; k <= 12; k++) if ((i + k) % 3 === 0) cells[`opt${k}`] = k % 4 === 0 ? { k: 'boolean', v: i % 2 === 0 } : (k - 1) % 3 === 1 ? n(k * i) : t(`値${k}`)

  return cells
}

export async function seedOrders(db: Db, projectId: string, userId: string, count: number): Promise<string> {
  const [folder] = await db.insert(s.folder).values({ projectId, kind: 'integration', name: '受注' }).returning()
  const [spec] = await db.insert(s.testSpec).values({ projectId, folderId: folder!.id, kind: 'integration', code: 'IT-ORD-01', name: '受注登録', contentHash: definitionHash({ columns: ORDER_COLUMNS, steps: [] }) }).returning()
  await db.insert(s.specColumn).values(ORDER_COLUMNS.map(({ options, ...c }, position) => ({ specId: spec!.id, ...c, constraints: options ? { options } : {}, position })))
  let afterId: string | null = null
  const creates = Array.from({ length: count }, (_, i) => {
    const { code, name, note, ...values } = orderCells(i)
    const str = (v: CellValue | undefined): string => (v?.k === 'text' ? v.v : '')
    const row = { id: randomUUID(), afterId, code: str(code), name: str(name), note: str(note), values }
    afterId = row.id
    return row
  })
  await db.transaction((tx) => applyCaseBatch(tx, { actor: { userId, isSystemAdmin: false, channel: 'cli' } }, projectId, spec!.id, { creates, updates: [], deletes: [] }))
  return spec!.id
}

/** 偽の受注システムに対して実行できる仕様。3件に1件は数量の期待値が違い、得意先 CRASH は異常終了する */
export async function seedRunnable(ctx: Ctx, projectId: string, code: string, name: string, count: number): Promise<void> {
  const operations = await listOperations(ctx, projectId)
  const op = (id: string): string => operations.find((o) => o.externalId === id)!.id
  const ref = (path: string) => ({ from: 'ref' as const, path })
  const eq = (name: string, actual: string, expected: string) => ({ name, enabled: true, rule: { op: 'eq' as const, actual: ref(actual), expected: ref(expected) } })
  const { id } = await createSpec(ctx, projectId, { kind: 'integration', folderId: null, code, name })
  await saveDefinition(ctx, projectId, id, 1, {
    columns: [col('customer', '得意先', 'text', 'input', { required: true }), col('qty', '数量', 'number', 'input'), col('expMessage', '期待メッセージ', 'text', 'expected'), col('expQty', '期待DB数量', 'number', 'expected')],
    steps: [
      { key: 'order', name: '受注登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty') }, assertions: [eq('画面メッセージ', 'steps.order.message', 'expected.expMessage')] },
      { key: 'db', name: 'DB確認', kind: 'operation', operationId: op('orders'), inputs: { orderId: ref('steps.order.orderId') }, assertions: [eq('登録された数量', 'steps.db.rows.0.qty', 'expected.expQty')] },
    ],
  })
  let afterId: string | null = null
  const creates = Array.from({ length: count }, (_, i) => {
    const row = { id: randomUUID(), afterId, code: `R${String(i + 1).padStart(3, '0')}`, values: { customer: t(i === count - 1 ? 'CRASH' : `C${i + 1}`), qty: n(i + 1), expMessage: t('登録しました'), expQty: n(i % 3 === 2 ? 999 : i + 1) } }
    afterId = row.id
    return row
  })
  await updateCases(ctx, projectId, id, randomUUID(), { creates, updates: [], deletes: [] })
}

/** 2営業日にまたがるシナリオ。夜間バッチを待ち、数量で出荷を分け、最後に人が確かめる。業務日付とバッチは手動で登録する */
export async function seedScenario(ctx: Ctx, projectId: string, environmentId: string): Promise<void> {
  const calendar = await createCalendar(ctx, projectId, { name: '営業日', closedWeekdays: [0, 6], exceptions: [] })
  await updateEnvironment(ctx, projectId, environmentId, 1, { calendarId: calendar.id })
  const manual = { operationId: null, inputs: {}, valuePath: '', successValue: '' }
  await putSource(ctx, projectId, environmentId, 'business_date', '', 0, manual)
  await putSource(ctx, projectId, environmentId, 'batch', 'ACC010', 0, manual)
  await recordState(ctx, projectId, environmentId, { kind: 'business_date', key: '', date: '2026-10-01', note: '' })
  const operations = await listOperations(ctx, projectId)
  const op = (id: string): string => operations.find((o) => o.externalId === id)!.id
  const ref = (path: string) => ({ from: 'ref' as const, path })
  const columns = [col('customer', '得意先', 'text', 'input', { required: true }), col('qty', '数量', 'number', 'input')]
  const order = (key: string, name: string) => ({ key, name, kind: 'operation' as const, operationId: op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty') }, assertions: [] })
  const shared = await createSpec(ctx, projectId, { kind: 'procedure', folderId: null, code: 'CP-SHIP', name: '出荷と照会' })
  await saveDefinition(ctx, projectId, shared.id, 1, {
    columns, steps: [
      order('ship', '出荷入力'),
      { key: 'find', name: '出荷の照会', kind: 'operation', operationId: op('orders'), inputs: { orderId: ref('steps.ship.orderId') }, assertions: [{ name: '件数', enabled: true, rule: { op: 'eq', actual: ref('steps.find.rowCount'), expected: { from: 'const', value: n(1) } } }] },
      { key: 'out', name: '出荷番号の引き渡し', kind: 'set_variable', set: [{ name: 'shipId', value: ref('steps.ship.orderId') }], assertions: [] },
    ],
  })
  const { id } = await createSpec(ctx, projectId, { kind: 'scenario', folderId: null, code: 'SC-01', name: '受注から出荷まで' })
  const inputs = { customer: ref('input.customer'), qty: ref('input.qty') }
  await saveDefinition(ctx, projectId, id, 1, {
    columns, steps: [
      order('order', '受注登録'),
      { key: 'nightly', name: '夜間バッチの完了待ち', kind: 'wait', condition: { all: [{ kind: 'batch', key: 'ACC010', day: 0 }] }, deadline: { day: 1, time: '09:00' }, assertions: [] },
      { key: 'size', name: '数量で分ける', kind: 'branch', day: 1, cases: [{ branch: '分割', when: { op: 'gte', actual: ref('input.qty'), expected: { from: 'const', value: n(100) } } }], otherwise: '一括', assertions: [] },
      { key: 'bulk', name: '一括出荷', kind: 'procedure', day: 1, procedureId: shared.id, inputs, after: [{ key: 'size', branch: '一括' }], assertions: [] },
      { key: 'split', name: '分割出荷', kind: 'procedure', day: 1, procedureId: shared.id, inputs, after: [{ key: 'size', branch: '分割' }], assertions: [] },
      { key: 'slip', name: '出荷伝票の確認', kind: 'manual', day: 1, instruction: '伝票の数量が受注と同じであること', requireComment: true, after: [{ key: 'bulk' }, { key: 'split' }], assertions: [] },
    ],
  })
  let afterId: string | null = null
  const creates = ([['S-01', '正常受注', 'S1', 5], ['S-02', '分割出荷', 'S2', 200], ['S-03', '応答が途切れる受注', 'LOST', 1], ['S-04', '中断する受注', 'S4', 3]] as const).map(([code, name, customer, qty]) => {
    const row = { id: randomUUID(), afterId, code, name, values: { customer: t(customer), qty: n(qty) } }
    afterId = row.id
    return row
  })
  await updateCases(ctx, projectId, id, randomUUID(), { creates, updates: [], deletes: [] })
}
