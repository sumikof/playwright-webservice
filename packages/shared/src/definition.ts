import type { CellValue, ColumnRule, ColumnType } from './cell-value.js'

/** 仕様・共通データの列 */
export interface ColumnDef {
  /** 参照名。${input.<key>} や ${expected.<key>} で使う */
  key: string
  title: string
  role: 'input' | 'expected' | 'attribute'
  type: ColumnType
  required: boolean
  sensitive: boolean
  options?: string[] | undefined
}

export const ruleOf = (c: Pick<ColumnDef, 'type' | 'required' | 'options'>): ColumnRule => ({
  type: c.type, ...(c.required && { required: true }), ...(c.type === 'select' && { options: c.options ?? [] }),
})

/** 参照名の規則。steps.order.total のように . で区切るため、. を含めない */
export const KEY_PATTERN = /^[A-Za-z][\w-]{0,99}$/

export type Values = Record<string, CellValue>

/** 計算。文字の式は評価せず、構文木だけを保存する。集計(sum・min・max)と length は、明細の列も受け取る */
export const CALC_FNS = ['add', 'sub', 'mul', 'div', 'sum', 'min', 'max', 'length', 'addBusinessDays', 'monthEnd', 'monthEndBusinessDay', 'fiscalYearEnd', 'fiscalYearEndBusinessDay'] as const
/** 日付の計算。営業日を使うものは、環境のカレンダーが要る */
export const CALENDAR_FNS: readonly string[] = ['addBusinessDays', 'monthEndBusinessDay', 'fiscalYearEndBusinessDay']
export type CalcFn = (typeof CALC_FNS)[number]
/** 引数の数。undefined は1つ以上 */
export const CALC_ARGS: Record<CalcFn, number | undefined> = { add: 2, sub: 2, mul: 2, div: 2, sum: undefined, min: undefined, max: undefined, length: 1, addBusinessDays: 2, monthEnd: 2, monthEndBusinessDay: 2, fiscalYearEnd: 2, fiscalYearEndBusinessDay: 2 }

/** 値の指定。固定値・参照・計算。参照では、明細の全行の列を steps.q.rows.*.qty のように表す */
export type Binding = ({ from: 'const'; value: CellValue } | { from: 'ref'; path: string } | { from: 'calc'; fn: CalcFn; args: Binding[] }) & { /** 共通手順の機密の入力に渡した値。展開のときに付ける */ sensitive?: true }

export const COMPARE_OPS = [
  'eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'between', 'contains', 'notContains', 'startsWith', 'matches',
  'isNull', 'isNotNull', 'isEmpty', 'isNotEmpty', 'isBlank', 'isNotBlank', 'in',
] as const
export type CompareOp = (typeof COMPARE_OPS)[number]
/** 期待値を使わない比較 */
export const UNARY_OPS: ReadonlySet<CompareOp> = new Set(['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty', 'isBlank', 'isNotBlank'])

export const ROUND_MODES = ['halfUp', 'down', 'up', 'halfEven'] as const
export type RoundMode = (typeof ROUND_MODES)[number]
export interface CompareOptions {
  /** 比べる型。省略時は期待値の型 */
  as?: 'text' | 'number' | 'boolean' | 'date' | undefined
  /** 前後の空白を除いて比べる */
  trim?: boolean | undefined
  /** 全角・半角などの違いをそろえて比べる(NFKC) */
  nfkc?: boolean | undefined
  /** 期待と実測の両方を丸めてから比べる */
  round?: { digits: number; mode: RoundMode } | undefined
  /** |期待 − 実測| がこの値以下なら一致とする。10進の文字列 */
  tolerance?: string | undefined
  /** 期待が NULL のとき空文字も一致とする(Oracle は空文字を NULL として扱うため) */
  emptyEqualsNull?: boolean | undefined
}
export interface Check {
  op: CompareOp
  actual: Binding
  expected?: Binding | undefined
  /** between の上限(その値を含む) */
  to?: Binding | undefined
  /** in の候補 */
  list?: Binding[] | undefined
  options?: CompareOptions | undefined
}
/** 明細の期待。工程の出力の配列、共通データの行(match に合う行だけ)、その場で書いた表 */
export type RowSource =
  | Binding
  | { from: 'shared'; /** shared.<コード> */ path: string; match?: { column: string; value: Binding } | undefined }
  | { from: 'table'; rows: Record<string, Binding>[] }
export interface RowColumn { /** 実測の列 */ actual: string; /** 期待の列 */ expected: string; /** 行を対応付ける列 */ key?: boolean | undefined; options?: CompareOptions | undefined }
/** 明細どうしを比べ、不足・余分・値の違いを求める */
export interface RowsRule { rows: 'equal'; actual: Binding; expected: RowSource; columns: RowColumn[]; /** 対応付けの列を使わず、並び順で比べる */ ordered?: boolean | undefined; /** 期待にない行があってもよい */ allowExtra?: boolean | undefined }
/** 明細の各行を調べる。条件の中では row.<列> で、その行の値を参照する */
export interface EachRule { each: 'every' | 'some'; of: Binding; rule: Rule }
/** 順序と重複を問わず、値の集まりを比べる。contains は、実測が候補をすべて含むこと */
export interface SetRule { set: 'equal' | 'contains'; actual: Binding; list: Binding[] }
/** サーバーに組み込んだ検証。任意のコードは実行しない */
export interface RegisteredRule { registered: string; args: Record<string, Binding> }
export type Rule = Check | RowsRule | EachRule | SetRule | RegisteredRule | { all: Rule[] } | { any: Rule[] } | { not: Rule }

/** 登録済みの検証の説明。処理はサーバーの verify/registered.ts に置く */
export const REGISTERED: Record<string, { title: string; args: { name: string; title: string; type: ColumnType; options?: string[] }[] }> = {
  checkDigit: { title: 'チェックデジット（JANなどのモジュラス10・ウェイト3）', args: [{ name: 'value', title: '番号（末尾が検査数字）', type: 'text' }] },
  consumptionTax: {
    title: '消費税額の計算（税抜金額 × 税率）',
    args: [{ name: 'net', title: '税抜金額', type: 'number' }, { name: 'rate', title: '税率（%）', type: 'number' }, { name: 'rounding', title: '端数', type: 'select', options: ['切捨て', '四捨五入', '切上げ'] }, { name: 'tax', title: '確かめる税額', type: 'number' }],
  },
}

export interface AssertionDef { name: string; rule: Rule; enabled: boolean }

/** 先に終わる工程。分岐の枝から続くときは、枝の名前を添える */
export interface Edge { key: string; branch?: string | undefined }

/** 待つ条件。day は D0 からの営業日数 */
export type WaitCheck =
  /** 実日付での時刻。HH:MM */
  | { kind: 'datetime'; day: number; time: string }
  /** 環境の業務日付が、その営業日以降になる */
  | { kind: 'business_date'; day: number }
  /** その業務日付のバッチが正常に終わる */
  | { kind: 'batch'; key: string; day: number }
  /** 名前付きクエリの結果が、条件を満たす。結果は、その工程の出力として参照する */
  | { kind: 'query'; operationId: string; inputs: Record<string, Binding>; until: Rule }
  | { kind: 'signal'; key: Binding }
  | { kind: 'manual'; label: string }
export type WaitRule = WaitCheck | { all: WaitRule[] } | { any: WaitRule[] }
/** 過ぎても待ち続け、画面で知らせる */
export interface Deadline { day: number; time: string }

interface StepBase {
  /** steps.<key> で参照する名前 */
  key: string
  name: string
  assertions: AssertionDef[]
  /** 省略時は直前の工程。空の配列は、最初から始める */
  after?: Edge[] | undefined
  /** 営業日。D0 からの営業日数。省略時は 0 */
  day?: number | undefined
}
export type StepDef =
  | (StepBase & { kind: 'operation'; operationId: string; /** 契約の項目(address.city のように . で区切る) → 値 */ inputs: Record<string, Binding> })
  | (StepBase & { kind: 'verify' })
  | (StepBase & { kind: 'set_variable'; set: { name: string; value: Binding }[] })
  /** 上から順に調べ、最初に成り立った枝へ進む。どれも成り立たなければ otherwise */
  | (StepBase & { kind: 'branch'; cases: { branch: string; when: Rule }[]; otherwise: string })
  | (StepBase & { kind: 'wait'; condition: WaitRule; deadline?: Deadline | undefined })
  | (StepBase & { kind: 'manual'; instruction: string; requireComment: boolean; deadline?: Deadline | undefined })
  /** 共通手順の呼び出し。共通手順の変数を steps.<key>.<変数> で参照できる */
  | (StepBase & { kind: 'procedure'; procedureId: string; /** 共通手順の入力の列 → 値 */ inputs: Record<string, Binding> })

/** 仕様の定義。工程は依存の順に実行する */
export interface Definition { columns: ColumnDef[]; steps: StepDef[] }

/** run.<名前> のうち、本システムが用意するもの */
export const RUN_BUILTINS = { id: 'この試行に固有の文字列（登録するデータの重複を避けるときに使う）', date: '実行開始日（日本時間）' } as const
