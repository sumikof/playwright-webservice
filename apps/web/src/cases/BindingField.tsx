import { type Binding, type CellValue, type ColumnType, formatCell, parseCell } from '@pws/shared'
import type { ReactNode } from 'react'
import { RefPicker } from '../table/RefPicker'

export interface Source { group: string; path: string; label: string; type: ColumnType }

export const EMPTY: Binding = { from: 'const', value: { k: 'text', v: '' } }

/** 値の指定。ケースの列や前の工程の出力から選ぶか、固定値を入れる */
export function BindingField({ projectId, label, value, onChange, sources, type = 'text', guess = false, optional = false }: {
  projectId: string; label: string; value: Binding | undefined; onChange: (b: Binding | undefined) => void; sources: readonly Source[]; type?: ColumnType; optional?: boolean
  /** 文字の項目でも、数値や日付と読める固定値はその型にする(大小の比較で、文字の順に比べないため) */
  guess?: boolean
}): ReactNode {
  const path = value?.from === 'ref' ? value.path : undefined
  const listed = sources.some((s) => s.path === path)
  const text = value?.from === 'const' ? formatCell(value.value, { type }) : ''
  const parse = (input: string): CellValue => {
    const value = parseCell(input, { type })
    if (!guess || type !== 'text') return value
    return (['number', 'date'] as const).map((t) => parseCell(input, { type: t })).find((v) => v.k === 'number' || v.k === 'date') ?? value
  }
  return (
    <span className="binding">
      <select
        aria-label={label} value={value === undefined ? '' : value.from === 'const' ? '=' : path}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === '=' ? EMPTY : { from: 'ref', path: e.target.value })}
      >
        {(optional || value === undefined) && <option value="">{optional ? '（送らない）' : '（選んでください）'}</option>}
        {path !== undefined && !listed && <option value={path}>{path}</option>}
        {[...Map.groupBy(sources, (s) => s.group)].map(([group, list]) => (
          <optgroup key={group} label={group}>{list.map((s) => <option key={s.path} value={s.path}>{s.label}</option>)}</optgroup>
        ))}
        <option value="=">固定値を入力…</option>
      </select>
      {value?.from === 'const' && <input key={text} aria-label={`${label}の固定値`} defaultValue={text} onKeyDown={(e) => {
        // Enter で送信するフォームの中でも、入力した値を先に反映する
        if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
        e.preventDefault()
        e.currentTarget.blur()
      }} onBlur={(e) => e.target.value !== text && onChange({ from: 'const', value: parse(e.target.value) })} />}
      <RefPicker projectId={projectId} label={label} onPick={(p) => onChange({ from: 'ref', path: p })} />
    </span>
  )
}
