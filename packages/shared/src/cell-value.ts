/**
 * テストデータ1セルの値。NULL・空文字・未設定・先頭ゼロ・数値・日付を型として区別する(F02)。
 * 表記規則は docs/design/value-rules.md を正とする。
 */
export type CellValue =
  | { k: 'unset' }
  | { k: 'null' }
  | { k: 'text'; v: string }
  /** 桁落ちを避けるため10進文字列で保持する */
  | { k: 'number'; v: string }
  | { k: 'boolean'; v: boolean }
  /** YYYY-MM-DD */
  | { k: 'date'; v: string }
  /** 共通データ・前工程出力などへの参照。例: shared.customerA.code */
  | { k: 'ref'; path: string }
  /** 型に合わない入力。利用者が貼り付けた文字を失わないよう原文を保持する */
  | { k: 'invalid'; raw: string; reason: InvalidReason }

export type InvalidReason = 'number' | 'boolean' | 'date' | 'select' | 'ref' | 'undecided'

export type ColumnType = 'text' | 'number' | 'boolean' | 'date' | 'select'

export interface ColumnRule {
  type: ColumnType
  required?: boolean
  options?: readonly string[]
  /** ケースIDや名称など、文字しか入らない列。NULLや参照の表記を解釈しない */
  plain?: boolean
}

/** 空セルを貼り付けたときの扱い。Excelでは未設定と空文字を区別できないため、利用者が選ぶ */
export type BlankPolicy = 'unset' | 'empty' | 'keep'

export const UNSET: CellValue = Object.freeze({ k: 'unset' })
/** 生成したケースの、まだ決めていない期待値。人が決めるまで実行の対象から外す */
export const UNDECIDED: CellValue = Object.freeze({ k: 'invalid', raw: '（未確定）', reason: 'undecided' })
export const NULL: CellValue = Object.freeze({ k: 'null' })

const REF = /^\$\{([A-Za-z][\w-]*(?:\.[\w-]+)+)\}$/
const NUMBER = /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/
const DATE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/

function normalizeNumber(raw: string): string {
  const negative = raw.startsWith('-')
  const [int = '0', frac] = raw.replace(/^[+-]/, '').replaceAll(',', '').split('.')
  const body = int.replace(/^0+(?=\d)/, '') + (frac === undefined ? '' : `.${frac}`)
  return negative && /[1-9]/.test(body) ? `-${body}` : body
}

function parseDate(raw: string): string | undefined {
  const m = DATE.exec(raw)
  if (!m) return undefined
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const date = new Date(0)
  date.setUTCFullYear(y, mo - 1, d)
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return undefined
  return `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/**
 * セルの表記文字列を値にする。
 * 空 = 未設定 / `""` = 空文字 / `NULL` = NULL / `（未確定）` = 期待値をまだ決めていない / `${a.b}` = 参照 / `'` 始まり = 以降をそのまま文字列
 */
export function parseCell(input: string, rule: ColumnRule): CellValue {
  if (input === '') return UNSET
  if (rule.plain) return { k: 'text', v: input }
  if (input === '""') return { k: 'text', v: '' }
  if (input === 'NULL') return NULL
  if (input === '（未確定）') return UNDECIDED
  const ref = REF.exec(input)
  if (ref) return { k: 'ref', path: ref[1]! }
  // 数値列へあえて文字を入れるなど、型の境界を試すケースのため、どの型の列でも使える
  if (input.startsWith("'")) return { k: 'text', v: input.slice(1) }

  switch (rule.type) {
    case 'text':
      return { k: 'text', v: input }
    case 'number': {
      const t = input.trim()
      return NUMBER.test(t) ? { k: 'number', v: normalizeNumber(t) } : { k: 'invalid', raw: input, reason: 'number' }
    }
    case 'boolean': {
      const t = input.trim().toLowerCase()
      return t === 'true' || t === 'false'
        ? { k: 'boolean', v: t === 'true' }
        : { k: 'invalid', raw: input, reason: 'boolean' }
    }
    case 'date': {
      const d = parseDate(input.trim())
      return d ? { k: 'date', v: d } : { k: 'invalid', raw: input, reason: 'date' }
    }
    case 'select':
      return rule.options?.includes(input) ? { k: 'text', v: input } : { k: 'invalid', raw: input, reason: 'select' }
  }
}

function parsesAs(v: string, rule: ColumnRule): boolean {
  const parsed = parseCell(v, rule)
  return parsed.k === 'text' && parsed.v === v
}

/** 値を編集・コピー用の表記にする。同じ rule の parseCell で同じ値に戻る */
export function formatCell(value: CellValue, rule: ColumnRule = { type: 'text' }): string {
  switch (value.k) {
    case 'unset':
      return ''
    case 'null':
      return 'NULL'
    case 'text':
      if (rule.plain) return value.v
      if (value.v === '') return '""'
      return parsesAs(value.v, rule) ? value.v : `'${value.v}`
    case 'boolean':
      return String(value.v)
    case 'number':
    case 'date':
      return value.v
    case 'ref':
      return `\${${value.path}}`
    case 'invalid':
      return value.raw
  }
}

export type CellIssue = 'required' | InvalidReason

export function validateCell(value: CellValue, rule: ColumnRule): CellIssue | undefined {
  if (value.k === 'invalid') return value.reason
  if (rule.required && value.k === 'unset') return 'required'
  return undefined
}

export function cellEquals(a: CellValue, b: CellValue): boolean {
  return a === b || (a.k === b.k && formatCell(a) === formatCell(b))
}
