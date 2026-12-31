import { randomUUID } from 'node:crypto'
import type { CellValue, ColumnDef, Values } from '@pws/shared'
import type { Db } from '../src/db/client.js'
import { applyCaseBatch } from '../src/service/cases.js'
import { definitionHash } from '../src/service/specs.js'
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
