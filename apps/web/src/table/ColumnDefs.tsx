import { type ColumnDef, KEY_PATTERN } from '@pws/shared'
import type { ReactNode } from 'react'
import type { Issue } from '../api'

const TYPES = { text: '文字', number: '数値', date: '日付', boolean: 'true/false', select: '選択肢' } as const
const ROLES = { input: '入力値', expected: '期待値', attribute: '属性' } as const

export const nextKey = (columns: readonly ColumnDef[]): string => {
  for (let n = columns.length + 1; ; n++) if (!columns.some((c) => c.key === `col${n}`)) return `col${n}`
}

/** 列の定義の編集。保存は呼び出し側が行う */
export function ColumnDefs({ columns, onChange, saved, withRole, issues, readOnly }: {
  columns: readonly ColumnDef[]
  onChange: (next: ColumnDef[]) => void
  /** 保存済みの参照名。変えると入力済みの値と切り離されるため固定する */
  saved: ReadonlySet<string>
  withRole: boolean
  issues: readonly Issue[]
  readOnly: boolean
}): ReactNode {
  const patch = (i: number, p: Partial<ColumnDef>): void => onChange(columns.map((c, k) => (k === i ? { ...c, ...p } : c)))
  const move = (i: number, d: number): void => {
    const next = [...columns]
    next.splice(i + d, 0, ...next.splice(i, 1))
    onChange(next)
  }
  const add = (role: ColumnDef['role']): void => onChange([...columns, { key: nextKey(columns), title: '', role, type: 'text', required: false, sensitive: false }])
  return (
    <fieldset className="plain" disabled={readOnly}>
      <table className="list defs">
        <thead><tr><th>見出し</th><th>参照名</th>{withRole && <th>区分</th>}<th>型</th><th>選択肢（コンマ区切り）</th><th>必須</th><th title="結果・ログ・出力で値を伏せます">機密</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {columns.map((c, i) => {
            const issue = issues.find((x) => x.path.startsWith(`columns.${i}.`))
            const n = `${i + 1}列目の`
            return (
              <tr key={i}>
                <td><input aria-label={`${n}見出し`} value={c.title} onChange={(e) => patch(i, { title: e.target.value })} />{issue && <small className="bad"> {issue.message}</small>}</td>
                <td><input aria-label={`${n}参照名`} value={c.key} disabled={saved.has(c.key)} pattern={KEY_PATTERN.source} onChange={(e) => patch(i, { key: e.target.value })} /></td>
                {withRole && <td><select aria-label={`${n}区分`} value={c.role} onChange={(e) => patch(i, { role: e.target.value as ColumnDef['role'] })}>{Object.entries(ROLES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>}
                <td><select aria-label={`${n}型`} value={c.type} onChange={(e) => patch(i, { type: e.target.value as ColumnDef['type'], ...(e.target.value === 'select' && { options: c.options ?? [] }) })}>{Object.entries(TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>
                <td>{c.type === 'select' && <Options label={`${n}選択肢`} value={c.options ?? []} onChange={(options) => patch(i, { options })} />}</td>
                <td><input type="checkbox" aria-label={`${n}必須`} checked={c.required} onChange={(e) => patch(i, { required: e.target.checked })} /></td>
                <td><input type="checkbox" aria-label={`${n}機密`} checked={c.sensitive} onChange={(e) => patch(i, { sensitive: e.target.checked })} /></td>
                <td className="actions">
                  <button type="button" aria-label={`${n}列を上へ`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button><button type="button" aria-label={`${n}列を下へ`} disabled={i === columns.length - 1} onClick={() => move(i, 1)}>↓</button>
                  <button type="button" aria-label={`${n}列を削除`} onClick={() => onChange(columns.filter((_, k) => k !== i))}>削除</button>
                </td>
              </tr>
            )
          })}
          {columns.length === 0 && <tr><td colSpan={8} className="muted">列がありません</td></tr>}
        </tbody>
      </table>
      <div className="line">
        <button type="button" onClick={() => add('input')}>＋ {withRole ? '入力値の列' : '列'}</button>
        {withRole && <button type="button" onClick={() => add('expected')}>＋ 期待値の列</button>}
        {withRole && <button type="button" onClick={() => add('attribute')}>＋ 属性の列</button>}
      </div>
    </fieldset>
  )
}

/** 入力の途中(末尾のコンマなど)で文字が消えないよう、離れたときに確定する */
function Options({ label, value, onChange }: { label: string; value: string[]; onChange: (v: string[]) => void }): ReactNode {
  const text = value.join(', ')
  return <input key={text} aria-label={label} defaultValue={text} onBlur={(e) => onChange(e.target.value.split(/[,、]/).map((s) => s.trim()).filter((s) => s !== ''))} />
}
