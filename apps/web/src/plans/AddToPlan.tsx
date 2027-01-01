import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import type { TableActions } from '../table/TableEditor'
import { useLoad } from '../useLoad'

export interface Plan { id: string; code: string; name: string; environmentId: string; environmentName: string; targetBuild: string | null; status: 'draft' | 'active' | 'closed'; startsOn: string | null; endsOn: string | null; version: number; items: number; unfrozen: number; outdated: number }

/** 表で選んだケースを計画に加える */
export function AddToPlan({ projectId, actions: { targets, save, notify } }: { projectId: string; actions: TableActions }): ReactNode {
  const [ids, setIds] = useState<string[]>()
  return <>
    <button disabled={targets.size === 0} title="選んだケースを、テスト計画の対象に加えます" onClick={() => void save().then((ok) => ok && setIds([...targets]))}>計画に追加…</button>
    {ids && <Choose {...{ projectId }} count={ids.length} onClose={() => setIds(undefined)} onPick={async (plan) => {
      const { added } = await api<{ added: number }>('POST', `/projects/${projectId}/plans/${plan.id}/items/batchUpdate`, { body: { addCaseIds: ids } })
      setIds(undefined)
      notify({ text: `「${plan.name}」に${added.toLocaleString()}件を加えました${added < ids.length ? `（${(ids.length - added).toLocaleString()}件は登録済み）` : ''}${plan.status === 'active' && added > 0 ? '。実行するには、計画の画面で版を取り込んでください' : ''}`, tone: 'info' })
    }} />}
  </>
}

function Choose({ projectId, count, onPick, onClose }: { projectId: string; count: number; onPick: (p: Plan) => Promise<void>; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const { data, error } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Plan[] }>('GET', `/projects/${projectId}/plans`, { signal }), [projectId]))
  const plans = data?.items.filter((p) => p.status !== 'closed') ?? []
  return (
    <dialog ref={ref} className="dialog" aria-label="計画に追加" onCancel={onClose}>
      <h2>{count.toLocaleString()}件を計画に追加</h2>
      <ErrorNote error={error} />
      {data && plans.length === 0 ? <p>計画がありません。<a href="#plan" onClick={onClose}>テスト計画</a>で作成してください</p> : data && (
        <Form submit="追加する" onSubmit={async ({ plan }) => onPick(plans.find((p) => p.id === plan)!)}>
          {() => <Field label="テスト計画">{(p) => <select {...p} name="plan">{plans.map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select>}</Field>}
        </Form>
      )}
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}
