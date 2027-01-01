import { hasRole, type ProjectRole } from '@pws/shared'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { api, ApiError, download, messageOf } from '../api'
import { ErrorNote } from '../form'
import { SpecPicker } from '../plans/Pickers'
import { Panes } from '../workspace/Workspace'

interface Change { kind: string; action: 'create' | 'update'; code: string; name: string; at?: string; stale?: boolean; fields: { label: string; before: string; after: string }[] }
interface Summary { counts: { kind: string; create: number; update: number; unchanged: number }[]; changes: Change[]; more: number; notes: string[]; stale: number }
interface Preview { id: string; expiresAt: string; summary: Summary }

const SECTIONS = [['specs', '仕様・手順・検証'], ['cases', 'ケース'], ['shared', '共通データ'], ['requirements', '要求・観点'], ['suites', 'スイート'], ['plans', 'テスト計画']] as const
const KINDS: Record<string, string> = { spec: '仕様', definition: '手順・検証・列', case: 'ケース', shared: '共通データ', sharedRow: '共通データの行', requirement: '要求', condition: '観点', link: '観点とケースの結び付き', suite: 'スイート', plan: '計画' }
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const n = (v: number): string => v.toLocaleString()

/** S70 取込・出力 */
export function Transfer({ projectId, role, head }: { projectId: string; role: ProjectRole; head: ReactNode }): ReactNode {
  return <Panes center={<>{head}<div className="coverage transfer"><Export projectId={projectId} />{hasRole(role, 'designer') ? <Import projectId={projectId} /> : <p className="muted pad">取り込みは、設計者と管理者だけができます</p>}</div></>} />
}

function Export({ projectId }: { projectId: string }): ReactNode {
  const [sections, setSections] = useState<ReadonlySet<string>>(new Set(SECTIONS.map(([k]) => k)))
  const [specIds, setSpecIds] = useState<string[]>([])
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState('')
  const [done, setDone] = useState<{ text?: string; error?: unknown }>({})
  const save = async (format: 'xlsx' | 'json'): Promise<void> => {
    setBusy(format)
    setDone({})
    try {
      const q = new URLSearchParams({ format, sections: SECTIONS.map(([k]) => k).filter((k) => sections.has(k)).join(), ...(specIds.length > 0 && { specIds: specIds.join() }) })
      setDone({ text: `${await download(`/projects/${projectId}/export?${q}`)} を保存しました` })
    } catch (error) {
      setDone({ error })
    } finally {
      setBusy('')
    }
  }
  return (
    <section aria-label="ファイルへ出力">
      <h3>ファイルへ出力</h3>
      <p className="muted">1つのファイルに、選んだ種類をまとめます。機密の値は伏せ、ファイルに含めません。</p>
      <div className="line" role="group" aria-label="出力する種類">{SECTIONS.map(([k, label]) => <label key={k} className="check"><input type="checkbox" checked={sections.has(k)} onChange={() => setSections(sections.symmetricDifference(new Set([k])))} />{label}</label>)}</div>
      <div className="line"><span>仕様とケースの範囲: <b>{specIds.length === 0 ? 'すべて' : `選んだ${n(specIds.length)}件の仕様`}</b></span><button onClick={() => setPicking(true)}>仕様を選ぶ…</button>{specIds.length > 0 && <button onClick={() => setSpecIds([])}>すべてに戻す</button>}</div>
      <div className="line">
        <button className="primary" disabled={busy !== '' || sections.size === 0} onClick={() => void save('xlsx')}>{busy === 'xlsx' ? '作成中…' : 'Excel で出力'}</button>
        <button disabled={busy !== '' || sections.size === 0} onClick={() => void save('json')}>{busy === 'json' ? '作成中…' : 'JSON で出力'}</button>
        <span className="muted">直して取り込むときは Excel、別のプロジェクトや環境へそのまま移すときは JSON が向いています</span>
      </div>
      {done.text && <p role="status">{done.text}</p>}
      <ErrorNote error={done.error} />
      {picking && <SpecPicker projectId={projectId} procedures title="出力する仕様を選ぶ" note="要求・共通データなどは、ここでの選択にかかわらず、すべて出力します。" submit={(_, count) => `${n(count)}件の仕様に絞る`} onClose={() => setPicking(false)} onPick={(ids) => { setSpecIds(ids); setPicking(false); return Promise.resolve() }} />}
    </section>
  )
}

function Import({ projectId }: { projectId: string }): ReactNode {
  const base = `/projects/${projectId}/imports`
  const input = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState<string>()
  const [failure, setFailure] = useState<{ name: string; error: unknown }>()
  const [preview, setPreview] = useState<Preview & { name: string }>()
  const [applied, setApplied] = useState<Summary>()
  const read = async (f: File): Promise<void> => {
    setReading(f.name)
    setFailure(undefined)
    setApplied(undefined)
    try {
      // ブラウザーが種類を決められないファイルもあるため、名前で見分ける
      setPreview({ name: f.name, ...(await api<Preview>('POST', base, { file: new Blob([f], { type: /\.json$/i.test(f.name) ? 'application/json' : XLSX }) })) })
    } catch (error) {
      setFailure({ name: f.name, error })
    } finally {
      setReading(undefined)
    }
  }
  return (
    <section aria-label="ファイルから取り込み">
      <h3>ファイルから取り込み</h3>
      <p className="muted">ここで出力した Excel か JSON を選びます。変わる内容を確かめるまで、何も変更しません。Excel に書かれていない行・工程・列は、そのまま残ります。</p>
      <div className="line drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f && !reading) void read(f) }}>
        <button className="primary" disabled={reading !== undefined} onClick={() => input.current?.click()}>{reading ? '調べています…' : 'ファイルを選ぶ…'}</button>
        <span className="muted">{reading ?? 'ここへドラッグしても選べます（20 MBまで）'}</span>
        <input ref={input} type="file" accept=".xlsx,.json" hidden aria-label="取り込むファイル" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void read(f) }} />
      </div>
      {failure && <div role="region" aria-label="取り込めない理由">
        <p className="bad"><b>{failure.name}</b> は取り込めません。{messageOf(failure.error)}</p>
        {failure.error instanceof ApiError && failure.error.issues.length > 0 && <table className="list"><thead><tr><th>場所</th><th>理由</th></tr></thead><tbody>{failure.error.issues.map((i, k) => <tr key={k}><td>{i.path}</td><td>{i.message}</td></tr>)}</tbody></table>}
      </div>}
      {applied && <div role="status"><p><b>取り込みました。</b></p><Counts summary={applied} /></div>}
      {preview && <Confirm base={base} preview={preview} onClose={() => setPreview(undefined)} onDone={(s) => { setPreview(undefined); setApplied(s) }} />}
    </section>
  )
}

const Counts = ({ summary }: { summary: Summary }): ReactNode => (
  <table className="list counts" aria-label="種類ごとの件数"><thead><tr><th>種類</th><th className="num">追加</th><th className="num">変更</th><th className="num">変更なし</th></tr></thead>
    <tbody>{summary.counts.map((c) => <tr key={c.kind}><td>{KINDS[c.kind] ?? c.kind}</td>{[c.create, c.update, c.unchanged].map((v, i) => <td key={i} className={`num${i === 2 || v === 0 ? ' muted' : ''}`}>{n(v)}</td>)}</tr>)}</tbody></table>
)

const PAGE = 200
function Confirm({ base, preview: { id, name, summary }, onClose, onDone }: { base: string; preview: Preview & { name: string }; onClose: () => void; onDone: (s: Summary) => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const [overwrite, setOverwrite] = useState(false)
  const [only, setOnly] = useState('')
  const [shown, setShown] = useState(PAGE)
  const total = summary.counts.reduce((s, c) => s + c.create + c.update, 0)
  const list = summary.changes.filter((c) => only === '' || (only === 'stale' ? c.stale : c.kind === only))
  const apply = async (): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      onDone((await api<{ summary: Summary }>('POST', `${base}/${id}/apply`)).summary)
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }
  return (
    <dialog ref={ref} className="dialog wide" aria-label="取り込みの確認" onCancel={(e) => { if (busy) e.preventDefault() }} onClose={onClose}>
      <h2>{name} を取り込むと変わる内容</h2>
      <div className="scroll">
        <Counts summary={summary} />
        {summary.notes.length > 0 && <ul className="notes" aria-label="注意">{summary.notes.map((t) => <li key={t}>{t}</li>)}</ul>}
        {total === 0 ? <p>変わるものはありません。</p> : <>
          <div className="line"><label>表示 <select aria-label="表示する変更" value={only} onChange={(e) => { setOnly(e.target.value); setShown(PAGE) }}><option value="">すべての変更</option>{summary.stale > 0 && <option value="stale">出力した後に変更されたもの</option>}{summary.counts.filter((c) => c.create + c.update > 0).map((c) => <option key={c.kind} value={c.kind}>{KINDS[c.kind] ?? c.kind}</option>)}</select></label></div>
          <table className="list changes" aria-label="変更の一覧"><thead><tr><th>種類</th><th>対象</th><th>区分</th><th>項目</th><th>今の内容</th><th>取り込む内容</th></tr></thead>
            <tbody>{list.slice(0, shown).map((c, i) => <Rows key={i} change={c} />)}</tbody></table>
          {list.length > shown && <button onClick={() => setShown(shown + PAGE)}>次の{n(Math.min(PAGE, list.length - shown))}件を表示</button>}
          {summary.more > 0 && <p className="muted">ほかに{n(summary.more)}件の変更があります（件数は上の表に含みます）</p>}
        </>}
      </div>
      {summary.stale > 0 && <p className="bad"><label><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />出力した後に画面で変更された{n(summary.stale)}件も、ファイルの内容で上書きする</label></p>}
      <ErrorNote error={error} />
      {error instanceof ApiError && error.issues.length > 0 && <ul>{error.issues.map((i, k) => <li key={k}><b>{i.path}</b>　{i.message}</li>)}</ul>}
      <div className="line end"><button disabled={busy} onClick={() => ref.current?.close()}>{total === 0 ? '閉じる' : 'やめる'}</button>
        {total > 0 && <button className="primary" disabled={busy || (summary.stale > 0 && !overwrite) || (error instanceof ApiError && error.status === 409)} onClick={() => void apply()}>{busy ? '取り込んでいます…' : `${n(total)}件を取り込む`}</button>}</div>
    </dialog>
  )
}

function Rows({ change: c }: { change: Change }): ReactNode {
  const fields = c.fields.length > 0 ? c.fields : [{ label: '', before: '', after: '' }]
  return fields.map((f, i) => <tr key={i} className={i === 0 ? 'first' : ''}>
    {i === 0 ? <><td>{KINDS[c.kind] ?? c.kind}</td><td title={c.at}>{c.code}{c.name && <small className="muted">{c.name}</small>}</td><td>{c.action === 'create' ? '追加' : '変更'}{c.stale && <small className="bad">出力後に変更あり</small>}</td></> : <td colSpan={3} />}
    <td>{f.label}</td><td className="val">{f.before}</td><td className="val">{f.after}</td>
  </tr>)
}
