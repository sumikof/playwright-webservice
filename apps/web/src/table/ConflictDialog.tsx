import { formatCell, UNSET } from '@pws/shared'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type Cells, changedKeys } from './store'

export interface RowConflict {
  id: string
  /** null は相手が削除した行 */
  current: { cells: Cells; version: number } | null
}
type Side = 'mine' | 'theirs'

/** 他の人の変更と自分の変更をセル単位で並べ、残す方を利用者が選ぶ */
export function ConflictDialog({ conflicts, columns, mine, base, onResolve, onCancel }: {
  conflicts: readonly RowConflict[]
  columns: readonly { key: string; title: string }[]
  mine: (id: string) => Cells | null
  base: (id: string) => Cells | undefined
  onResolve: (items: (RowConflict & { cells: Cells | null })[]) => void
  onCancel: () => void
}): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [choice, setChoice] = useState<ReadonlyMap<string, Side>>(new Map())
  const rows = conflicts.map((c) => {
    const my = mine(c.id)
    const old = base(c.id) ?? {}
    const cells = my && c.current ? changedKeys(my, c.current.cells) : []
    // 自分が変えていないセルは、相手の値を初期値にする
    return { ...c, my, title: formatCell((my ?? c.current?.cells ?? {}).code ?? (my ?? c.current?.cells ?? {}).key ?? UNSET) || '（ID未設定）', cells: cells.map((key) => ({ key, initial: (changedKeys(my!, old).includes(key) ? 'mine' : 'theirs') as Side })) }
  })
  const sideOf = (id: string, key: string, initial: Side): Side => choice.get(`${id}/${key}`) ?? initial
  const pick = (id: string, key: string, side: Side): void => setChoice((m) => new Map(m).set(`${id}/${key}`, side))
  const all = (side: Side): void => setChoice(new Map(rows.flatMap((r) => (r.cells.length > 0 ? r.cells.map((c) => c.key) : ['']).map((k) => [`${r.id}/${k}`, side]))))
  const text = (cells: Cells | null | undefined, key: string): string => formatCell(cells?.[key] ?? UNSET) || '（未設定）'
  const resolve = (): void => onResolve(rows.map((r) => {
    if (!r.my || !r.current) return { ...r, cells: sideOf(r.id, '', 'theirs') === 'mine' ? r.my : r.current?.cells ?? null }
    const cells = { ...r.my }
    for (const c of r.cells) if (sideOf(r.id, c.key, c.initial) === 'theirs') cells[c.key] = r.current.cells[c.key] ?? UNSET
    return { ...r, cells }
  }))
  const option = (id: string, key: string, initial: Side, side: Side, label: string): ReactNode => (
    <label><input type="radio" name={`${id}/${key}`} checked={sideOf(id, key, initial) === side} onChange={() => pick(id, key, side)} />{label}</label>
  )
  return (
    <dialog ref={ref} className="dialog" aria-label="他の利用者の変更との競合" onCancel={onCancel}>
      <h2>他の利用者が先に変更した行が{conflicts.length}件あります</h2>
      <p>まだ何も保存していません。残す値を選んでください。</p>
      <div className="line"><button onClick={() => all('mine')}>すべて自分の値</button><button onClick={() => all('theirs')}>すべて相手の値</button></div>
      <div className="scroll">
        <table className="list">
          <thead><tr><th>行</th><th>列</th><th>自分の値</th><th>相手の値</th></tr></thead>
          <tbody>
            {rows.flatMap((r) => {
              if (!r.my || !r.current) {
                return [<tr key={r.id}><td>{r.title}</td><td>行の削除</td><td>{option(r.id, '', 'theirs', 'mine', r.my ? '自分の内容で残す' : '削除する')}</td><td>{option(r.id, '', 'theirs', 'theirs', r.current ? '相手の内容で残す' : '削除のままにする')}</td></tr>]
              }
              return r.cells.map((c) => (
                <tr key={r.id + c.key}><td>{r.title}</td><td>{columns.find((x) => x.key === c.key)?.title ?? c.key}</td><td>{option(r.id, c.key, c.initial, 'mine', text(r.my, c.key))}</td><td>{option(r.id, c.key, c.initial, 'theirs', text(r.current!.cells, c.key))}</td></tr>
              ))
            })}
          </tbody>
        </table>
      </div>
      <div className="line end"><button onClick={onCancel}>編集に戻る</button><button className="primary" onClick={resolve}>選んだ内容で保存する</button></div>
    </dialog>
  )
}
