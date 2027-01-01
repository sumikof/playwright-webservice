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

/** 値の指定。式は使わず、固定値か参照だけを保存する */
export type Binding = ({ from: 'const'; value: CellValue } | { from: 'ref'; path: string }) & { /** 共通手順の機密の入力に渡した値。展開のときに付ける */ sensitive?: true }

export const COMPARE_OPS = [
  'eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'between', 'contains', 'notContains', 'startsWith', 'matches',
  'isNull', 'isNotNull', 'isEmpty', 'isNotEmpty', 'isBlank', 'isNotBlank',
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
  options?: CompareOptions | undefined
}
export type Rule = Check | { all: Rule[] } | { any: Rule[] } | { not: Rule }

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
