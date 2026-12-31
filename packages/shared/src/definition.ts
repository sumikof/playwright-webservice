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
