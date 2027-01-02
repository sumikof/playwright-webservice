import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import type { TableActions } from '../table/TableEditor'
import { useLoad } from '../useLoad'

export interface Plan { id: string; code: string; name: string; environmentId: string; environmentName: string; targetBuild: string | null; maxConcurrency: number | null; status: 'draft' | 'active' | 'closed'; startsOn: string | null; endsOn: string | null; version: number; items: number; unfrozen: number; outdated: number }
export interface Suite { id: string; code: string; name: string; version: number; cases: number }

/** 表で選んだケースを、計画かスイートに加える */
export function AddToPlan({ projectId, actions: { targets, save, notify } }: { projectId: string; actions: TableActions }): ReactNode {
  const [ids, setIds] = useState<string[]>()
  return <>
    <button disabled={targets.size === 0} title="選んだケースを、テスト計画の対象か、スイートに加えます" onClick={() => void save().then((ok) => ok && setIds([...targets]))}>計画に追加…</button>
    {ids && <Choose {...{ projectId }} count={ids.length} onClose={() => setIds(undefined)} onPick={async (to) => {
      const { added } = await api<{ added: number }>('POST', `/projects/${projectId}/${'items' in to ? 'plans' : 'suites'}/${to.id}/items/batchUpdate`, { body: { addCaseIds: ids } })
      setIds(undefined)
      notify({ text: `「${to.name}」に${added.toLocaleString()}件を加えました${added < ids.length ? `（${(ids.length - added).toLocaleString()}件は登録済み）` : ''}${'items' in to && to.status === 'active' && added > 0 ? '。実行するには、計画の画面で版を取り込んでください' : ''}`, tone: 'info' })
    }} />}
  </>
}

const options = (list: readonly (Plan | Suite)[]): ReactNode => list.map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)
function Choose({ projectId, count, onPick, onClose }: { projectId: string; count: number; onPick: (p: Plan | Suite) => Promise<void>; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const { data, error } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [plans, suites] = await Promise.all([api<{ items: Plan[] }>('GET', `/projects/${projectId}/plans`, { signal }), api<{ items: Suite[] }>('GET', `/projects/${projectId}/suites`, { signal })])
    return { plans: plans.items.filter((p) => p.status !== 'closed'), suites: suites.items }
  }, [projectId]))
  return (
    <dialog ref={ref} className="dialog" aria-label="計画に追加" onCancel={onClose}>
      <h2>{count.toLocaleString()}件を計画・スイートに追加</h2>
      <ErrorNote error={error} />
      {data && data.plans.length + data.suites.length === 0 ? <p>計画もスイートもありません。<a href="#plan" onClick={onClose}>テスト計画</a>か<a href="#asset/suites" onClick={onClose}>スイート</a>で作成してください</p> : data && (
        <Form submit="追加する" onSubmit={async ({ to }) => onPick([...data.plans, ...data.suites].find((p) => p.id === to)!)}>
          {() => <Field label="追加先" hint="スイートは、繰り返し使うケースのまとまりです。複数の計画に加えられます">{(p) => <select {...p} name="to">
            {data.plans.length > 0 && <optgroup label="テスト計画">{options(data.plans)}</optgroup>}{data.suites.length > 0 && <optgroup label="スイート">{options(data.suites)}</optgroup>}
          </select>}</Field>}
        </Form>
      )}
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}
