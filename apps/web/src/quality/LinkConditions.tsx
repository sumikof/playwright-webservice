import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { ErrorNote } from '../form'
import type { TableActions } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { type Condition, type Link, loadConditions, loadLinks, setLinks } from './api'

export interface Links { conditions: Condition[]; links: Link[]; reload: () => void; error: unknown }
/** この仕様のケースと観点の結び付き */
export function useLinks(projectId: string, specId: string): Links {
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [conditions, links] = await Promise.all([loadConditions(projectId, signal), loadLinks(projectId, `specId=${specId}`, signal)])
    return { conditions, links }
  }, [projectId, specId]))
  return { conditions: data?.conditions ?? [], links: data?.links ?? [], reload, error }
}

export function CaseConditions({ links: { conditions, links }, caseId }: { links: Links; caseId: string }): ReactNode {
  const ids = new Set(links.filter((l) => l.caseId === caseId).map((l) => l.conditionId))
  const mine = conditions.filter((c) => ids.has(c.id))
  return <fieldset><legend>観点</legend>{mine.length === 0 ? <p className="muted">なし</p> : <ul className="plain">{mine.map((c) => <li key={c.id}>{c.code} {c.title}</li>)}</ul>}</fieldset>
}

/** 表で選んだケースに、観点を結び付ける */
export function LinkConditions({ projectId, specId, links, actions: { targets, save, notify } }: { projectId: string; specId: string; links: Links; actions: TableActions }): ReactNode {
  const [ids, setIds] = useState<string[]>()
  return <>
    <button disabled={targets.size === 0} title="選んだケースが、どの観点を確かめるものかを決めます" onClick={() => void save().then((ok) => ok && setIds([...targets]))}>観点…</button>
    {ids && <Choose {...{ projectId, specId, links }} caseIds={ids} onClose={() => setIds(undefined)} onDone={(text) => { setIds(undefined); links.reload(); notify({ text, tone: 'info' }) }} />}
  </>
}

function Choose({ projectId, specId, links: { conditions, links, error }, caseIds, onClose, onDone }: { projectId: string; specId: string; links: Links; caseIds: string[]; onClose: () => void; onDone: (text: string) => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const [changed, setChanged] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [failure, setFailure] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const target = new Set(caseIds)
  const count = Map.groupBy(links.filter((l) => target.has(l.caseId)), (l) => l.conditionId)
  const q = query.trim().toLowerCase()
  const shown = conditions.filter((c) => (all || c.specId === null || c.specId === specId || count.has(c.id)) && (q === '' || `${c.code} ${c.title}`.toLowerCase().includes(q)))
  const apply = async (): Promise<void> => {
    setBusy(true)
    try {
      for (const linked of [true, false]) {
        const list = [...changed].filter(([, v]) => v === linked).map(([id]) => id)
        if (list.length > 0) await setLinks(projectId, list, caseIds, linked)
      }
      onDone(`${caseIds.length.toLocaleString()}件のケースの観点を変えました`)
    } catch (err) { setFailure(err); setBusy(false) }
  }
  return (
    <dialog ref={ref} className="dialog wide" aria-label="観点の結び付け" onCancel={onClose}>
      <h2>{caseIds.length.toLocaleString()}件のケースの観点</h2>
      <ErrorNote error={error ?? failure} />
      {conditions.length === 0 ? <p>観点がまだありません。<a href="#asset/quality" onClick={onClose}>要求・観点</a>で追加してください</p> : <>
        <div className="line"><input type="search" aria-label="観点を検索" placeholder="観点を検索" value={query} onChange={(e) => setQuery(e.target.value)} /><label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />ほかの仕様の観点も示す</label></div>
        <div className="scroll">
          {shown.map((c) => {
            const n = count.get(c.id)?.length ?? 0
            const now = changed.get(c.id) ?? n === caseIds.length
            return <label key={c.id} className="check block"><input type="checkbox" checked={now} ref={(el) => { if (el) el.indeterminate = !changed.has(c.id) && n > 0 && n < caseIds.length }} onChange={(e) => setChanged(new Map(changed).set(c.id, e.target.checked))} />
              {c.code} {c.title}{c.excludedReason && <small className="muted">（対象外: {c.excludedReason}）</small>}{!changed.has(c.id) && n > 0 && n < caseIds.length && <small className="muted">（{n}件だけに付いています）</small>}</label>
          })}
          {shown.length === 0 && <p className="muted">当てはまる観点がありません</p>}
        </div>
      </>}
      <div className="line end"><button onClick={onClose}>閉じる</button><button className="primary" disabled={changed.size === 0 || busy} onClick={() => void apply()}>{busy ? '処理中…' : '反映する'}</button></div>
    </dialog>
  )
}
