import { hasRole, type ProjectRole } from '@pws/shared'
import { api } from '../api'
import { ErrorNote } from '../form'
import { type ReactNode, useEffect, useRef, useState } from 'react'

export interface Artifact { id: string; kind: string; name: string; status: string; statusReason: string | null; contentType: string | null; sizeBytes: number | null; restricted: boolean }
type File = Artifact & { step: string }
const size = (n: number | null): string => (n === null ? '' : n < 1024 * 1024 ? `${Math.ceil(n / 1024).toLocaleString()} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

export function Evidence({ projectId, files, role, finished, attempt, onChanged }: {
  projectId: string; files: File[]; role: ProjectRole; finished: boolean; attempt: { id: string; keepEvidence: boolean; evidenceExpiresAt: string | null }; onChanged: () => void
}): ReactNode {
  const [failure, setFailure] = useState<unknown>()
  const [open, setOpen] = useState<File>()
  const url = (f: File): string => `/api/v1/projects/${projectId}/artifacts/${f.id}/content`
  if (files.length === 0) return <p className="empty">{finished ? '証跡はありません。成功したときの画像を残すかは操作ごとに決まり、失敗したときは画像と Trace を取得します' : '操作が終わると、画像などがここに表示されます'}</p>
  const card = (f: File): ReactNode => {
    if (f.status !== 'available') return <p className={f.status === 'pending' ? 'muted' : 'bad'}>{f.statusReason}</p>
    if (f.restricted && !hasRole(role, 'designer')) return <p className="muted">入力した値などを含むため、設計者以上が開けます</p>
    const image = f.contentType?.startsWith('image/')
    return <>
      {image && <button className="thumb" onClick={() => setOpen(f)} aria-label={`${f.name} を拡大する`}><img src={url(f)} alt={f.name} loading="lazy" /></button>}
      <div className="line">
        {f.kind === 'trace' && <button onClick={() => setOpen(f)}>Trace を開く</button>}
        <a href={url(f)} download={f.name}>保存</a><small className="muted">{size(f.sizeBytes)}</small>
      </div>
    </>
  }
  return <>
    {(attempt.evidenceExpiresAt || attempt.keepEvidence) && files.some((f) => f.status === 'available') && (
      <div className="line pad">
        <label className="check"><input type="checkbox" checked={attempt.keepEvidence} disabled={!hasRole(role, 'executor')} onChange={(e) => { setFailure(undefined); api('PUT', `/projects/${projectId}/attempts/${attempt.id}/keep-evidence`, { body: { keep: e.target.checked } }).then(onChanged, setFailure) }} />期限が来ても残す</label>
        <span className="muted">{attempt.evidenceExpiresAt ? `${new Date(attempt.evidenceExpiresAt).toLocaleDateString('ja-JP')} を過ぎると、証跡だけが消えます` : 'この実行の証跡は消えません'}</span>
        <ErrorNote error={failure} />
      </div>
    )}
    <div className="evidence">
      {files.map((f) => <figure key={f.id}><figcaption>{f.step}<br /><b>{f.name}</b></figcaption>{card(f)}</figure>)}
      {open && <Viewer key={open.id} file={open} url={url(open)} onClose={() => setOpen(undefined)} />}
    </div>
  </>
}

function Viewer({ file, url, onClose }: { file: File; url: string; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  return (
    <dialog ref={ref} className="dialog viewer" aria-label={file.name} onClose={onClose}>
      <header className="line"><h2>{file.step}　{file.name}</h2><button className="push" autoFocus onClick={() => ref.current?.close()}>閉じる</button></header>
      {file.kind === 'trace' ? <iframe title={`${file.name} の内容`} src={`/trace/index.html?trace=${encodeURIComponent(new URL(url, location.href).href)}`} /> : <div className="scroll"><img src={url} alt={file.name} /></div>}
    </dialog>
  )
}
