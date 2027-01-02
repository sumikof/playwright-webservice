import { type CellValue, formatCell, UNSET, type Values } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { ErrorNote } from '../form'
import { useLoad } from '../useLoad'

interface Item { version: number; at: string; actor: string | null; diff: Record<string, unknown> }
const show = (v: unknown): string => {
  if (v === undefined || v === null || v === '') return '（未設定）'
  if (Array.isArray(v)) return v.join(', ') || '（未設定）'
  if (typeof v === 'object' && 'k' in v) return formatCell(v as CellValue) || '（未設定）'
  return String(v)
}

/** ケースの変更履歴。誰が、いつ、どの値を変えたか。path はケースのパス */
export function History({ path, titles, reloadKey, onRestored }: { onRestored?: () => void; path: string; titles: ReadonlyMap<string, string>; reloadKey: unknown }): ReactNode {
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Item[] }>('GET', `${path}/history`, { signal }), [path]))
  useEffect(() => { reload() }, [reloadKey, reload])
  const [failure, setFailure] = useState<unknown>()
  const name = (k: string): string => titles.get(k) ?? k
  const rows = (item: Item): ReactNode => {
    const { created, restored, deleted, ...cells } = item.diff as { created?: { values?: Values }; restored?: { values?: Values }; deleted?: boolean }
    const whole = created ?? restored
    if (deleted) return '行を削除'
    if (whole) return `${created ? '行を追加' : '削除を取り消し'}（${Object.keys(whole.values ?? {}).length}項目）`
    return <ul>{Object.entries(cells as Record<string, [unknown, unknown]>).map(([k, [a, b]]) => <li key={k}>{name(k)}: {show(a ?? UNSET)} → {show(b ?? UNSET)}</li>)}</ul>
  }
  const restore = async (i: Item): Promise<void> => {
    if (!confirm(`このケースを、${new Date(i.at).toLocaleString('ja-JP')} の変更を保存した時点の内容に戻しますか？ いまの内容も履歴に残ります`)) return
    try {
      await api('POST', `${path}/revisions/${i.version}/restore`, { version: data!.items[0]!.version })
      onRestored!()
    } catch (err) {
      setFailure(err)
    }
  }
  return (
    <>
      <ErrorNote error={failure ?? error} />
      <table className="history">
        <thead><tr><th>日時</th><th>変更した人</th><th>内容</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>{data?.items.map((i, n) => <tr key={i.version}><td>{new Date(i.at).toLocaleString('ja-JP')}</td><td>{i.actor}</td><td>{rows(i)}</td><td>{onRestored && n > 0 && !i.diff.deleted && <button onClick={() => void restore(i)}>この時点に戻す</button>}</td></tr>)}</tbody>
      </table>
    </>
  )
}
