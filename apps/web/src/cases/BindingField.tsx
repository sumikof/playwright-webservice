import { type Binding, CALC_ARGS, type CalcFn, type CellValue, type ColumnType, formatCell, parseCell } from '@pws/shared'
import type { ReactNode } from 'react'
import { RefPicker } from '../table/RefPicker'

export interface Source {
  group: string; path: string; label: string; type: ColumnType
  /** 明細そのものなら、その列。1つの値としては選べない */
  columns?: { path: string; label: string; type: ColumnType }[]
  /** 明細の全行の、1つの列 */
  list?: true
}
export type Want = 'value' | 'table' | 'list'
const kindOf = (s: Source): Want => (s.columns ? 'table' : s.list ? 'list' : 'value')
const FN: Record<CalcFn, string> = { add: '＋ 足す', sub: '− 引く', mul: '× 掛ける', div: '÷ 割る', sum: '合計', min: '最小', max: '最大', length: '件数・文字数', addBusinessDays: '営業日を加える' }

export const EMPTY: Binding = { from: 'const', value: { k: 'text', v: '' } }

/** 値の指定。ケースの列や前の工程の出力から選ぶか、固定値を入れる */
export function BindingField({ projectId, label, value, onChange, sources, type = 'text', guess = false, optional = false, want = ['value'], calc = true }: {
  projectId: string; label: string; value: Binding | undefined; onChange: (b: Binding | undefined) => void; sources: readonly Source[]; type?: ColumnType; optional?: boolean
  /** 文字の項目でも、数値や日付と読める固定値はその型にする(大小の比較で、文字の順に比べないため) */
  guess?: boolean
  /** 選べるもの。明細や、明細の列を受け取るかどうか */
  want?: readonly Want[]
  calc?: boolean
}): ReactNode {
  const path = value?.from === 'ref' ? value.path : undefined
  const offered = sources.filter((s) => want.includes(kindOf(s)))
  const listed = offered.some((s) => s.path === path)
  const text = value?.from === 'const' ? formatCell(value.value, { type }) : ''
  const parse = (input: string): CellValue => {
    const value = parseCell(input, { type })
    if (!guess || type !== 'text') return value
    return (['number', 'date'] as const).map((t) => parseCell(input, { type: t })).find((v) => v.k === 'number' || v.k === 'date') ?? value
  }
  const first: Binding = value ?? { from: 'const', value: { k: 'number', v: '0' } }
  return (
    <span className={value?.from === 'calc' ? 'binding calc' : 'binding'}>
      <select
        aria-label={label} value={value === undefined ? '' : value.from === 'const' ? '=' : value.from === 'calc' ? '()' : path}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === '=' ? EMPTY : e.target.value === '()' ? { from: 'calc', fn: 'add', args: [first, { from: 'const', value: { k: 'number', v: '1' } }] } : { from: 'ref', path: e.target.value })}
      >
        {(optional || value === undefined) && <option value="">{optional ? '（送らない）' : '（選んでください）'}</option>}
        {path !== undefined && !listed && <option value={path}>{path}</option>}
        {[...Map.groupBy(offered, (s) => s.group)].map(([group, list]) => (
          <optgroup key={group} label={group}>{list.map((s) => <option key={s.path} value={s.path}>{s.label}</option>)}</optgroup>
        ))}
        {want.includes('value') && <option value="=">固定値を入力…</option>}
        {calc && want.includes('value') && <option value="()">計算する…</option>}
      </select>
      {value?.from === 'calc' && <CalcFields {...{ projectId, label, sources, onChange }} value={value} />}
      {value?.from === 'const' && <input key={text} aria-label={`${label}の固定値`} defaultValue={text} onKeyDown={(e) => {
        // Enter で送信するフォームの中でも、入力した値を先に反映する
        if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
        e.preventDefault()
        e.currentTarget.blur()
      }} onBlur={(e) => e.target.value !== text && onChange({ from: 'const', value: parse(e.target.value) })} />}
      {want.includes('value') && value?.from !== 'calc' && <RefPicker projectId={projectId} label={label} onPick={(p) => onChange({ from: 'ref', path: p })} />}
    </span>
  )
}

function CalcFields({ projectId, label, value, sources, onChange }: { projectId: string; label: string; value: Extract<Binding, { from: 'calc' }>; sources: readonly Source[]; onChange: (b: Binding) => void }): ReactNode {
  const many = CALC_ARGS[value.fn] === undefined
  const want: readonly Want[] = value.fn === 'length' ? ['table', 'list', 'value'] : many ? ['list', 'value'] : ['value']
  const number: Binding = { from: 'const', value: { k: 'number', v: '1' } }
  const change = (fn: CalcFn): void => {
    const count = CALC_ARGS[fn] ?? value.args.length
    onChange({ ...value, fn, args: Array.from({ length: count }, (_, i) => value.args[i] ?? number) })
  }
  const set = (i: number, b: Binding | undefined): void => onChange({ ...value, args: value.args.flatMap((a, k) => (k !== i ? [a] : b ? [b] : [])) })
  return (
    <span className="calc-args">
      <select aria-label={`${label}の計算`} value={value.fn} onChange={(e) => change(e.target.value as CalcFn)}>{Object.entries(FN).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
      {value.args.map((a, i) => (
        <span key={i}>
          <BindingField {...{ projectId, sources, want }} label={`${label}の計算の値${i + 1}`} guess value={a} onChange={(b) => b && set(i, b)} />
          {many && value.args.length > 1 && <button type="button" aria-label={`${label}の計算の値${i + 1}を削除`} onClick={() => set(i, undefined)}>×</button>}
        </span>
      ))}
      {many && <button type="button" onClick={() => onChange({ ...value, args: [...value.args, number] })}>＋ 値</button>}
      <button type="button" title="計算をやめ、最初の値に戻します" aria-label={`${label}の計算をやめる`} onClick={() => onChange(value.args[0]!)}>計算をやめる</button>
    </span>
  )
}
