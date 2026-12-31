import type { ReactNode } from 'react'

export interface ColumnSetting {
  key: string
  width: number
  hidden?: boolean
  frozen?: boolean
}

interface Props {
  settings: readonly ColumnSetting[]
  titles: ReadonlyMap<string, string>
  onChange: (next: ColumnSetting[]) => void
  onReset: () => void
  onClose: () => void
}

/** 列の表示・固定・並び順。固定列は先頭にまとまるよう並べ替える */
export function ColumnPanel({ settings, titles, onChange, onReset, onClose }: Props): ReactNode {
  const patch = (key: string, p: Partial<ColumnSetting>): void => {
    const next = settings.map((s) => (s.key === key ? { ...s, ...p } : s))
    onChange([...next.filter((s) => s.frozen), ...next.filter((s) => !s.frozen)])
  }
  const move = (i: number, d: -1 | 1): void => {
    const next = [...settings]
    const [a, b] = [next[i]!, next[i + d]]
    if (!b || !!a.frozen !== !!b.frozen) return
    next[i] = b
    next[i + d] = a
    onChange(next)
  }
  const visible = settings.filter((s) => !s.hidden).length
  return (
    <div className="popover colpanel" role="dialog" aria-label="列の設定" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <header>
        <b>列の設定</b>
        <button onClick={() => onChange(settings.map((s) => ({ ...s, hidden: false })))}>すべて表示</button>
        <button onClick={onReset}>初期状態に戻す</button>
        <button onClick={onClose} aria-label="閉じる">✕</button>
      </header>
      <ul>
        {settings.map((s, i) => {
          const title = titles.get(s.key) ?? s.key
          return (
            <li key={s.key}>
              <label><input type="checkbox" checked={!s.hidden} disabled={!s.hidden && visible === 1} onChange={(e) => patch(s.key, { hidden: !e.target.checked })} />{title}</label>
              <button aria-pressed={!!s.frozen} title="左端に固定" onClick={() => patch(s.key, { frozen: !s.frozen })}>固定</button>
              <button aria-label={`${title}を前へ`} onClick={() => move(i, -1)}>↑</button>
              <button aria-label={`${title}を後ろへ`} onClick={() => move(i, 1)}>↓</button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
