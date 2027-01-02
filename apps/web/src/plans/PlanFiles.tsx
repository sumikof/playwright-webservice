import { hasRole, type ProjectRole } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api, download, messageOf } from '../api'
import { ErrorNote } from '../form'
import { useLoad } from '../useLoad'

/** 結果の Excel と、証跡の ZIP */
export function PlanFiles({ base, role, specs, notify }: { base: string; role: ProjectRole; specs: readonly { id: string; name: string }[]; notify: (n: { text: string; tone: 'info' | 'warn' }) => void }): ReactNode {
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const report = async (): Promise<void> => {
    setBusy(true)
    try {
      notify({ text: `${await download(`${base}/report`)} を保存しました`, tone: 'info' })
    } catch (err) {
      notify({ text: messageOf(err), tone: 'warn' })
    } finally {
      setBusy(false)
    }
  }
  return <>
    <button disabled={busy} title="結果・進捗・網羅性・失敗の原因・再テスト・証跡の一覧を、1つの Excel にまとめます" onClick={() => void report()}>{busy ? '作成中…' : '結果を出力'}</button>
    <button onClick={() => setOpen(true)}>証跡を出力…</button>
    {open && <Evidence {...{ base, role, specs }} onClose={() => setOpen(false)} />}
  </>
}

function Evidence({ base, role, specs, onClose }: { base: string; role: ProjectRole; specs: readonly { id: string; name: string }[]; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [q, setQ] = useState({ failed: false, all: false, restricted: false, specId: '' })
  const query = new URLSearchParams(Object.entries(q).filter(([, v]) => v).map(([k, v]) => [k, String(v)])).toString()
  const { data, error } = useLoad(useCallback((signal: AbortSignal) => api<{ files: number; bytes: number; problem: string | null }>('GET', `${base}/evidence/summary?${query}`, { signal }), [base, query]))
  const box = (key: 'failed' | 'all' | 'restricted', label: string): ReactNode => <label className="check block"><input type="checkbox" checked={q[key]} onChange={(e) => setQ({ ...q, [key]: e.target.checked })} />{label}</label>
  return (
    <dialog ref={ref} className="dialog" aria-label="証跡の出力" onClose={onClose}>
      <h2>証跡を1つの ZIP にまとめる</h2>
      <p className="muted">仕様・ケース・試行ごとのフォルダーに分け、一覧の Excel を付けます。</p>
      <p><label>仕様 <select value={q.specId} onChange={(e) => setQ({ ...q, specId: e.target.value })}><option value="">すべて</option>{specs.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label></p>
      {box('failed', '不合格・エラーの試行だけ')}{box('all', 'やり直す前の試行も含める')}{hasRole(role, 'designer') && box('restricted', 'Trace も含める（画面に入力した値が残っていることがあります）')}
      <ErrorNote error={error} />
      <p role="status">{data ? data.problem ?? `${data.files.toLocaleString()}件、約 ${Math.max(0.1, data.bytes / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB` : '調べています…'}</p>
      <div className="line end"><button onClick={() => ref.current?.close()}>閉じる</button>{data && data.problem === null ? <a className="button primary" href={`/api/v1${base}/evidence?${query}`} download onClick={() => ref.current?.close()}>ZIP を保存</a> : <button disabled>ZIP を保存</button>}</div>
    </dialog>
  )
}
