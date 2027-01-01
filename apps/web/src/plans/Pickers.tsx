import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { SpecSummary } from '../cases/api'
import { ErrorNote, Form } from '../form'
import { useLoad } from '../useLoad'
import type { Suite } from './AddToPlan'

interface Choice { id: string; label: string; note: string; cases: number }

/** 仕様やスイートを検索して、複数選ぶ */
function Picker({ title, note, load, empty, submit, onPick, onClose }: { title: string; note: string; load: (signal: AbortSignal) => Promise<Choice[]>; empty: string; submit: (cases: number, count: number) => string; onPick: (ids: string[]) => Promise<void>; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const { data, error } = useLoad(load)
  const [q, setQ] = useState('')
  const [on, setOn] = useState<ReadonlySet<string>>(new Set())
  const word = q.trim().toLowerCase()
  const count = data?.filter((s) => on.has(s.id)).reduce((n, s) => n + s.cases, 0) ?? 0
  return (
    <dialog ref={ref} className="dialog" aria-label={title} onCancel={onClose}>
      <h2>{title}</h2>
      <p className="muted">{note}</p>
      <ErrorNote error={error} />
      {data?.length === 0 && <p>{empty}</p>}
      <input type="search" aria-label="検索" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="scroll">{data?.filter((s) => s.label.toLowerCase().includes(word)).map((s) => <div key={s.id}><label className="check"><input type="checkbox" checked={on.has(s.id)} onChange={() => setOn(on.has(s.id) ? on.difference(new Set([s.id])) : new Set(on).add(s.id))} />{s.label}<small className="muted">{s.note}</small></label></div>)}</div>
      <Form submit={submit(count, on.size)} onSubmit={() => onPick([...on])}>{() => null}</Form>
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}
const cases = (n: number): string => `${n.toLocaleString()}件`

export function SpecPicker({ projectId, note, title = '仕様を追加', submit = (n) => `${cases(n)}を加える`, procedures = false, onPick, onClose }: { projectId: string; note: string; title?: string; submit?: (cases: number, count: number) => string; /** 共通手順も選べるようにする */ procedures?: boolean; onPick: (ids: string[]) => Promise<void>; onClose: () => void }): ReactNode {
  const load = useCallback(async (signal: AbortSignal): Promise<Choice[]> => (await Promise.all((['integration', 'scenario', ...(procedures ? ['procedure' as const] : [])] as const).map(async (kind) =>
    (await api<{ items: SpecSummary[] }>('GET', `/projects/${projectId}/specs?kind=${kind}`, { signal })).items.map((s) => ({ id: s.id, label: `${s.code} ${s.name}`, note: kind === 'procedure' ? '共通手順' : `${kind === 'scenario' ? 'シナリオ' : '結合'}・${cases(s.caseCount)}`, cases: s.caseCount }))))).flat(), [projectId, procedures])
  return <Picker empty="仕様がまだありません" {...{ title, submit, note, load, onPick, onClose }} />
}
export function SuitePicker({ projectId, onPick, onClose }: { projectId: string; onPick: (ids: string[]) => Promise<void>; onClose: () => void }): ReactNode {
  const load = useCallback(async (signal: AbortSignal): Promise<Choice[]> => (await api<{ items: Suite[] }>('GET', `/projects/${projectId}/suites`, { signal })).items.map((s) => ({ id: s.id, label: `${s.code} ${s.name}`, note: cases(s.cases), cases: s.cases })), [projectId])
  return <Picker title="スイートを追加" note="いまスイートに含まれるケースを加えます。この後でスイートを変えても、計画の対象は変わりません。" empty="スイートがまだありません。共通資産の「スイート」で作成してください" submit={(_, n) => `${n.toLocaleString()}個のスイートを加える`} {...{ load, onPick, onClose }} />
}
