import { CSV_MASK, type CellValue, formatCell, UNSET, type Values } from '@pws/shared'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../api'
import { ErrorNote } from '../form'
import type { TableStore } from '../table/store'
import type { TableActions, TableColumn } from '../table/TableEditor'
import { toCells } from './api'
import type { CaseRow } from './CaseWorkspace'

interface Fields { code?: string; name?: string; note?: string; tags?: string[]; values: Values }
interface Plan {
  rows: number; unchanged: number; invalid: number; notes: string[]
  creates: (Fields & { line: number })[]; updates: (Fields & { line: number; id: string; version: number; stale: boolean })[]
}
type State = CaseRow['state']
const SHOWN = 200

/** 日本語版 Excel の「CSV（コンマ区切り）」は Shift_JIS で保存される */
function decode(bytes: ArrayBuffer): { text: string; encoding: string } {
  for (const [label, encoding] of [['utf-8', 'UTF-8'], ['shift_jis', 'Shift_JIS']] as const) {
    try { return { text: new TextDecoder(label, { fatal: true }).decode(bytes), encoding } } catch { /* 次の文字コードを試す */ }
  }
  throw new Error('文字コードを読み取れません。UTF-8 か Shift_JIS の CSV を選んでください')
}
/** 指定のあった項目だけをセルにする */
const cellsOf = (f: Fields): Record<string, CellValue> => {
  const full = toCells({ id: '', version: 0, code: f.code ?? '', name: f.name ?? '', note: f.note ?? '', tags: f.tags ?? [], values: {} })
  return { ...f.values, ...Object.fromEntries((['code', 'name', 'note', 'tags'] as const).filter((k) => f[k] !== undefined).map((k) => [k, full[k]!])) }
}

export function CsvTools({ projectId, specId, store, columns, dirty, busy, canEdit, actions }: {
  projectId: string; specId: string; store: TableStore<State>; columns: readonly TableColumn<State>[]; dirty: number; busy: boolean; canEdit: boolean; actions: TableActions
}): ReactNode {
  const base = `/projects/${projectId}/specs/${specId}/cases`
  const [file, setFile] = useState<{ name: string; encoding: string; plan: Plan }>()
  const [failure, setFailure] = useState<{ name: string; error: unknown }>()
  const [reading, setReading] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const why = dirty > 0 ? '先に保存してください。保存済みの内容を対象にします' : undefined

  const read = async (f: File): Promise<void> => {
    setReading(true)
    try {
      const { text, encoding } = decode(await f.arrayBuffer())
      setFile({ name: f.name, encoding, plan: await api<Plan>('POST', `${base}/import`, { body: { csv: text } }) })
    } catch (error) {
      setFailure({ name: f.name, error })
    } finally {
      setReading(false)
    }
  }
  const apply = (plan: Plan, updates: Plan['updates']): void => {
    const added = plan.creates.map((c) => store.newRow(cellsOf(c)))
    store.edit('CSVの取り込み', updates.flatMap((u) => Object.entries(cellsOf(u)).map(([col, value]) => ({ id: u.id, col, value }))), { index: store.getSnapshot().rows.length, rows: added })
    setFile(undefined)
    actions.notify({ text: `CSVから${(added.length + updates.length).toLocaleString()}件を表に反映しました。確かめて保存してください（元に戻すこともできます）`, tone: 'info' })
  }
  return (
    <>
      {dirty > 0 ? <button disabled title={why}>CSV出力</button> : <a className="button" href={`/api/v1${base}/export`} download>CSV出力</a>}
      {canEdit && <button disabled={busy || reading || dirty > 0} title={why} onClick={() => input.current?.click()}>{reading ? '読み込み中…' : 'CSV取込…'}</button>}
      <input ref={input} type="file" accept=".csv,text/csv" hidden aria-label="取り込むCSV" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void read(f) }} />
      {failure && <Failure {...failure} onClose={() => setFailure(undefined)} />}
      {file && <Preview {...{ ...file, store, columns }} onClose={() => setFile(undefined)} onApply={apply} />}
    </>
  )
}

function useModal(): React.RefObject<HTMLDialogElement | null> {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  return ref
}

function Failure({ name, error, onClose }: { name: string; error: unknown; onClose: () => void }): ReactNode {
  const ref = useModal()
  return (
    <dialog ref={ref} className="dialog" aria-label="CSVを取り込めません" onClose={onClose}>
      <h2>{name} を取り込めません</h2>
      {error instanceof Error && error.constructor === Error ? <p className="bad">{error.message}</p> : <ErrorNote error={error} />}
      {error instanceof ApiError && error.issues.length > 0 && <div className="scroll"><ul>{error.issues.map((i) => <li key={i.path + i.message}><b>{i.path}</b>　{i.message}</li>)}</ul></div>}
      <div className="line end"><button autoFocus onClick={() => ref.current?.close()}>閉じる</button></div>
    </dialog>
  )
}

function Preview({ name, encoding, plan, store, columns, onClose, onApply }: { name: string; encoding: string; plan: Plan; store: TableStore<State>; columns: readonly TableColumn<State>[]; onClose: () => void; onApply: (plan: Plan, updates: Plan['updates']) => void }): ReactNode {
  const ref = useModal()
  const [overwrite, setOverwrite] = useState(false)
  const stale = plan.updates.filter((u) => u.stale)
  const updates = overwrite ? plan.updates : plan.updates.filter((u) => !u.stale)
  // 画面を開いた後に他の人が変えていると、古い内容の上に反映してしまう
  const outdated = plan.updates.some((u) => store.versionOf(u.id) !== u.version)
  const total = plan.creates.length + updates.length
  const defs = new Map(columns.map((c) => [c.key, c]))
  const show = (key: string, v: CellValue): string => formatCell(v, defs.get(key)?.rule) || '（未設定）'
  const lines = [
    ...updates.flatMap((u) => Object.entries(cellsOf(u)).map(([key, v]) => ({ line: u.line, code: formatCell(store.savedCells(u.id)?.code ?? UNSET), kind: '変更', key, before: show(key, store.savedCells(u.id)?.[key] ?? UNSET), after: show(key, v) }))),
    ...plan.creates.map((c) => ({ line: c.line, code: c.code ?? '', kind: '追加', key: '', before: '', after: Object.entries(cellsOf(c)).filter(([k, v]) => k !== 'code' && v.k !== 'unset').map(([k, v]) => `${defs.get(k)?.title ?? k}: ${show(k, v)}`).join('、') })),
  ].sort((a, b) => a.line - b.line)
  const n = (v: number): string => v.toLocaleString()
  return (
    <dialog ref={ref} className="dialog" aria-label="CSVの取り込みの確認" onClose={onClose}>
      <h2>{name} を取り込みます</h2>
      <p>追加 <b>{n(plan.creates.length)}件</b>　変更 <b>{n(updates.length)}件</b>　変更なし {n(plan.unchanged)}件　<span className="muted">{n(plan.rows)}行・{encoding}</span></p>
      <p className="muted">CSVにないケースは削除しません。空のセルは未設定になります。機密の「{CSV_MASK}」は今の値を残します。</p>
      {plan.invalid > 0 && <p className="bad">列の型に合わない値が{n(plan.invalid)}件あります。元の文字のまま取り込み、直すまで実行の対象から外します</p>}
      {plan.notes.map((t) => <p key={t} className="bad">{t}</p>)}
      {stale.length > 0 && <p className="bad"><label><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />出力した後に変更された{n(stale.length)}件も、CSVの内容で上書きする</label></p>}
      {outdated && <p className="bad">この画面を開いた後に、他の利用者が変更しています。画面を読み込み直してから取り込んでください</p>}
      {lines.length > 0 && <div className="scroll">
        <table className="list">
          <thead><tr><th>CSVの行</th><th>ケースID</th><th>区分</th><th>列</th><th>今の値</th><th>取り込む値</th></tr></thead>
          <tbody>{lines.slice(0, SHOWN).map((l) => <tr key={`${l.line}/${l.key}`}><td>{l.line}</td><td>{l.code}</td><td>{l.kind}</td><td>{defs.get(l.key)?.title ?? l.key}</td><td className="val">{l.before}</td><td className="val">{l.after}</td></tr>)}</tbody>
        </table>
        {lines.length > SHOWN && <p className="muted">ほか{n(lines.length - SHOWN)}件。反映した後に表で確かめられます</p>}
      </div>}
      <div className="line end">
        <button onClick={() => ref.current?.close()}>やめる</button>
        <button className="primary" disabled={total === 0 || outdated} onClick={() => onApply(plan, updates)}>{total === 0 ? '取り込む変更がありません' : `${n(total)}件を表に反映する`}</button>
      </div>
    </dialog>
  )
}
