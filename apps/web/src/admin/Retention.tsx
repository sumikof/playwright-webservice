import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { ErrorNote } from '../form'
import { useLoad } from '../useLoad'

interface View { evidenceDays: number | null; version: number; files: number; bytes: number }
interface Preview { days: number; files: number; bytes: number; attempts: number }
export const sizeText = (n: number): string => (n < 1024 * 1024 ? `${Math.ceil(n / 1024).toLocaleString()} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`)

/** 画像と Trace を残す日数。結果と判定は消えない */
export function Retention({ projectId }: { projectId: string }): ReactNode {
  const path = `/projects/${projectId}/retention`
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<View>('GET', path, { signal }), [path]))
  const [draft, setDraft] = useState<string | null>()
  const [preview, setPreview] = useState<Preview>()
  const [failure, setFailure] = useState<unknown>()
  const [saved, setSaved] = useState(false)
  const value = draft === undefined ? (data?.evidenceDays?.toString() ?? null) : draft
  const days = value === null ? null : /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 3650 ? Number(value) : undefined
  useEffect(() => {
    if (!days || draft === undefined) return
    const abort = new AbortController()
    const timer = setTimeout(() => api<Omit<Preview, 'days'>>('GET', `${path}/preview?days=${days}`, { signal: abort.signal }).then((p) => setPreview({ ...p, days }), (err: unknown) => { if (!abort.signal.aborted) setFailure(err) }), 300)
    return () => { clearTimeout(timer); abort.abort() }
  }, [path, days, draft])
  if (!data) return <ErrorNote error={error} />
  const shown = days && preview?.days === days ? preview : undefined
  const change = (v: string | null): void => { setDraft(v); setSaved(false); setFailure(undefined) }
  const save = async (): Promise<void> => {
    if (shown && shown.files > 0 && !confirm(`実行 ${shown.attempts.toLocaleString()} 回分の証跡 ${shown.files.toLocaleString()} 個（${sizeText(shown.bytes)}）が、1時間以内に消えます。元に戻せません。よろしいですか？`)) return
    try {
      await api('PUT', path, { version: data.version, body: { evidenceDays: days } })
      setDraft(undefined); setSaved(true)
    } catch (err) { setFailure(err) }
    reload()
  }
  return (
    <section aria-label="証跡の保持期間">
      <h2>証跡の保持期間</h2>
      <p className="muted">画像と Trace を、実行が終わってから残す日数です。結果・判定・実測値は、期限が来ても消えません。実行ごとに「期限が来ても残す」を選べます。いま保存している量: {data.files.toLocaleString()} 個、{sizeText(data.bytes)}</p>
      <ErrorNote error={failure ?? error} />
      <div className="line" role="radiogroup" aria-label="証跡を残す期間">
        <label className="check"><input type="radio" checked={value === null} onChange={() => change(null)} />消さない</label>
        <label className="check"><input type="radio" checked={value !== null} onChange={() => change(data.evidenceDays?.toString() ?? '14')} />日数を決める</label>
        {value !== null && <><input className="short" type="number" min={1} max={3650} aria-label="残す日数" aria-invalid={days === undefined} value={value} onChange={(e) => change(e.target.value)} />日</>}
        <button className="primary" disabled={draft === undefined || days === undefined || days === data.evidenceDays || (days !== null && !shown)} onClick={() => void save()}>保存する</button>
        {days === undefined && <span className="bad">1〜3650 で入力してください</span>}
        {shown && draft !== undefined && <span className={shown.files > 0 ? 'bad' : 'muted'}>{shown.files > 0 ? `いま期限を過ぎている証跡: ${shown.files.toLocaleString()} 個（${sizeText(shown.bytes)}）` : 'いま期限を過ぎている証跡はありません'}</span>}
        {saved && <span role="status" className="good">保存しました</span>}
      </div>
    </section>
  )
}
