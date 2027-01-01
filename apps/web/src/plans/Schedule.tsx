import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Form } from '../form'
import { useLoad } from '../useLoad'

const KEEP = 'keep'
/** 選んだ対象の、担当と予定日をまとめて決める */
export function ScheduleDialog({ projectId, base, caseIds, period, onClose, onDone }: { projectId: string; base: string; caseIds: string[]; period: { from: string | null; to: string | null }; onClose: () => void; onDone: (text: string) => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const { data, error } = useLoad(useCallback((signal: AbortSignal) => api<{ items: { id: string; name: string }[] }>('GET', `/projects/${projectId}/assignees`, { signal }), [projectId]))
  const [who, setWho] = useState(KEEP)
  const [when, setWhen] = useState(KEEP)
  const count = caseIds.length.toLocaleString()
  return (
    <dialog ref={ref} className="dialog" aria-label="担当と予定日" onCancel={onClose}>
      <h2>{count}件の担当と予定日</h2>
      <ErrorNote error={error} />
      <Form submit="決める" onSubmit={async (v) => {
        const body = {
          caseIds, ...(who !== KEEP && { assigneeId: who || null }),
          ...(when === 'day' ? { plannedOn: v.day } : when === 'none' ? { plannedOn: null } : when === 'spread' ? { spread: { from: v.from, to: v.to } } : {}),
        }
        const { changed, days } = await api<{ changed: number; days: number }>('POST', `${base}/items/schedule`, { body })
        onDone(`${changed.toLocaleString()}件の担当・予定を決めました${days > 0 ? `（${days}日に割り振り）` : ''}`)
      }}>
        {(issue) => <>
          <label className="f">担当 <select aria-label="担当" value={who} onChange={(e) => setWho(e.target.value)}><option value={KEEP}>変えない</option><option value="">担当なしにする</option>{data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label className="f">予定日 <select aria-label="予定日の決め方" value={when} onChange={(e) => setWhen(e.target.value)}><option value={KEEP}>変えない</option><option value="day">日付を指定する</option><option value="spread">期間の営業日に、均等に割り振る</option><option value="none">予定日なしにする</option></select></label>
          {when === 'day' && <label className="f">日付 <input type="date" name="day" required defaultValue={period.from ?? ''} /></label>}
          {when === 'spread' && <div className="line"><input type="date" name="from" aria-label="割り振りの始まり" required defaultValue={period.from ?? ''} />〜<input type="date" name="to" aria-label="割り振りの終わり" required defaultValue={period.to ?? ''} /></div>}
          {when === 'spread' && <small className={issue('spread') ? 'bad' : 'muted'}>{issue('spread') ?? '表の順に割り振ります。環境の営業日カレンダーを使い、なければ土日を休みとします'}</small>}
        </>}
      </Form>
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}
