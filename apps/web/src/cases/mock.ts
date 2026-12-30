import type { CellValue, ColumnRule, Verdict } from '@pws/shared'
import type { CaseRow } from './store'

// 【モック】画面評価用の架空データ。サーバーにもplaywright-apiにも接続しない

export interface CaseColumn {
  key: string
  title: string
  width: number
  rule: ColumnRule
  tone: 'input' | 'expected' | undefined
}

const col = (key: string, title: string, width: number, rule: ColumnRule, tone?: CaseColumn['tone']): CaseColumn => ({
  key, title, width, rule, tone,
})
const text: ColumnRule = { type: 'text' }
const num: ColumnRule = { type: 'number' }
const date: ColumnRule = { type: 'date' }
const bool: ColumnRule = { type: 'boolean' }

export const CASE_COLUMNS: CaseColumn[] = [
  col('code', 'ケースID', 84, { type: 'text', required: true }),
  col('name', '名称', 190, text),
  col('view', '観点', 96, { type: 'select', options: ['下限外', '下限', '上限', '上限外', '必須', '文字種', '相関', '正常'] }),
  col('customer', '得意先コード', 120, { type: 'text', required: true }, 'input'),
  col('item', '商品コード', 100, text, 'input'),
  col('qty', '数量', 64, num, 'input'),
  col('price', '単価', 84, num, 'input'),
  col('due', '納期', 88, date, 'input'),
  col('priority', '区分', 60, { type: 'select', options: ['通常', '至急'] }, 'input'),
  col('remark', '摘要', 160, text, 'input'),
  col('expCode', '期待メッセージ', 108, text, 'expected'),
  col('expRows', 'DB登録件数', 86, num, 'expected'),
  col('expQty', 'DB数量', 70, num, 'expected'),
  col('expAmount', 'DB金額', 92, num, 'expected'),
  ...Array.from({ length: 12 }, (_, i) => col(`opt${i + 1}`, `拡張入力${i + 1}`, 92, i % 4 === 3 ? bool : i % 3 === 1 ? num : text, 'input')),
  ...Array.from({ length: 10 }, (_, i) => col(`exp${i + 1}`, `拡張期待${i + 1}`, 92, i % 3 === 1 ? num : text, 'expected')),
  col('note', '備考', 220, text),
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

export function createCases(count: number): CaseRow[] {
  return Array.from({ length: count }, (_, i) => {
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
    const first: Verdict = i % 13 === 5 ? 'FAIL' : i % 41 === 7 ? 'ERROR' : i % 5 === 4 && i % 3 === 0 ? 'PENDING' : 'PASS'
    const retried = first === 'FAIL' && i % 2 === 0
    return {
      id: `case-${i + 1}`, cells, first, latest: retried ? 'PASS' : first, attempts: first === 'PENDING' ? 0 : retried ? 2 : 1,
      running: false, executedCells: first === 'PENDING' ? null : cells, executedAt: first === 'PENDING' ? null : `12/${String(20 + (i % 9)).padStart(2, '0')} 1${i % 9}:0${i % 6}`,
    }
  })
}

/** 模擬実行の判定。入力から決まるため、再実行しても同じ理由で同じ結果になる */
export function simulateVerdict(row: CaseRow): Verdict {
  const h = [...row.id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, row.attempts)
  return h % 17 === 0 ? 'ERROR' : h % 7 === 0 ? 'FAIL' : 'PASS'
}

export interface TreeNode {
  id: string
  name: string
  count?: number
  children?: TreeNode[]
}

export const TREE: TreeNode[] = [
  {
    id: 'f1', name: '受注', children: [
      { id: 's1', name: '受注登録', count: 10_000 }, { id: 's2', name: '受注照会', count: 320 }, { id: 's3', name: '受注取消', count: 145 },
    ],
  },
  { id: 'f2', name: '出荷', children: [{ id: 's4', name: '出荷入力', count: 512 }, { id: 's5', name: '出荷実績照会', count: 88 }] },
  { id: 'f3', name: '売上', children: [{ id: 's6', name: '売上計上', count: 260 }, { id: 's7', name: '月次締め', count: 41 }] },
]
