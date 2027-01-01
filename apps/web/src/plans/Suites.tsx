import { type CellValue, hasRole, type ProjectRole, UNSET } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api, messageOf } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { TableStore } from '../table/store'
import { type TableColumn, TableEditor } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { Panes, Workspace } from '../workspace/Workspace'
import type { Suite } from './AddToPlan'
import { SpecPicker } from './Pickers'

interface Item { id: string; specId: string; specKind: string; specCode: string; specName: string; archived: boolean; caseId: string | null; caseCode: string; caseName: string; cases: number }
const plain = { type: 'text', plain: true } as const
const COLUMNS: TableColumn<object>[] = [
  { key: 'spec', title: '仕様', width: 260, rule: plain, frozen: true }, { key: 'code', title: 'ケース', width: 150, rule: plain },
  { key: 'name', title: '名称', width: 320, rule: plain }, { key: 'cases', title: 'いまの件数', width: 100, rule: plain },
]
const cell = (v: string): CellValue => (v === '' ? UNSET : { k: 'text', v })

/** S50 共通資産のうち、スイート。繰り返し使うケースのまとまり */
export function Suites({ projectId, role, rowHeight, head }: { projectId: string; role: ProjectRole; rowHeight: number; head: ReactNode }): ReactNode {
  const base = `/projects/${projectId}/suites`
  const canEdit = hasRole(role, 'designer')
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Suite[] }>('GET', base, { signal }), [base]))
  const [selected, setSelected] = useState<string>()
  const [dialog, setDialog] = useState<'new' | Suite>()
  const suite = data?.items.find((s) => s.id === selected) ?? data?.items[0]
  const left = <>
    {head}
    <div className="tree-tools"><b>スイート</b>{canEdit && <button onClick={() => setDialog('new')}>＋追加</button>}</div>
    <div role="listbox" aria-label="スイート">{data?.items.map((s) => <button key={s.id} role="option" aria-selected={s.id === suite?.id} className={`tree-item ${s.id === suite?.id ? 'on' : ''}`} onClick={() => setSelected(s.id)}><span>{s.name}</span><small>{s.cases.toLocaleString()}</small></button>)}</div>
    <ErrorNote error={error} />
  </>
  return <Workspace storageKey="suites" left={left}>
    {suite ? <SuiteItems key={suite.id} {...{ projectId, rowHeight, canEdit, suite }} base={`${base}/${suite.id}`} onChanged={reload} onEdit={() => setDialog(suite)} />
      : <Panes center={<p className="empty">{data ? `スイートは、疎通確認や回帰試験など、繰り返し使うケースのまとまりです${canEdit ? '。「＋追加」から作成してください' : ''}` : '読み込んでいます…'}</p>} />}
    {dialog && <SuiteDialog base={base} suite={dialog === 'new' ? undefined : dialog} onClose={() => setDialog(undefined)} onDone={(id) => { setDialog(undefined); reload(); if (id) setSelected(id) }} />}
  </Workspace>
}

function SuiteDialog({ base, suite, onClose, onDone }: { base: string; suite: Suite | undefined; onClose: () => void; onDone: (id?: string) => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const title = suite ? 'スイートの設定' : 'スイートの追加'
  const [error, setError] = useState<unknown>()
  const save = (body: object): Promise<unknown> => api('PATCH', `${base}/${suite!.id}`, { version: suite!.version, body })
  return <dialog ref={ref} className="dialog" aria-label={title} onCancel={onClose}>
    <h2>{title}</h2>
    <Form submit={suite ? '変更する' : '追加する'} onSubmit={async (v) => { if (suite) { await save(v); return onDone() } onDone((await api<{ id: string }>('POST', base, { body: v })).id) }}>
      {(issue) => <>
        <Field label="スイートID" hint="例: SMOKE" issue={issue('code')}>{(p) => <input {...p} name="code" defaultValue={suite?.code} required autoFocus />}</Field>
        <Field label="名称" hint="例: 疎通確認" issue={issue('name')}>{(p) => <input {...p} name="name" defaultValue={suite?.name} required />}</Field>
      </>}
    </Form>
    <ErrorNote error={error} />
    <div className="line end">{suite && <button onClick={() => confirm(`スイート「${suite.name}」を保管しますか？ 一覧に出なくなります。ケースと、加えた計画は変わりません`) && void save({ archived: true }).then(() => onDone(), setError)}>保管…</button>}<button onClick={onClose}>閉じる</button></div>
  </dialog>
}

function SuiteItems({ projectId, base, rowHeight, canEdit, suite, onChanged, onEdit }: { projectId: string; base: string; rowHeight: number; canEdit: boolean; suite: Suite; onChanged: () => void; onEdit: () => void }): ReactNode {
  const { data: store, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const s = new TableStore({})
    s.load((await api<{ items: Item[] }>('GET', `${base}/items`, { signal })).items.map((i) => ({ id: i.id, version: 1, cells: {
      spec: cell(`${i.specCode} ${i.specName}`), code: cell(i.caseId ? i.caseCode : '（すべて）'), name: cell(i.cases === 0 ? (i.archived ? '（仕様は保管済み）' : i.caseId ? '（削除済み）' : '（ケースがありません）') : i.caseId ? i.caseName : '後から増えたケースも含みます'), cases: cell(String(i.cases)),
    } })))
    return s
  }, [base]))
  const [adding, setAdding] = useState(false)
  const changed = (): void => { reload(); onChanged() }
  return <Panes center={<>
    <ErrorNote error={error} />
    {store && <TableEditor store={store} columns={COLUMNS} name={suite.name} settingsKey="columns.suite" rowHeight={rowHeight} canEdit={false} empty={canEdit ? '「仕様を追加」か、ケースの表の「計画に追加」で加えてください' : 'ケースがまだありません'}
      onSave={() => Promise.resolve({})} readConflicts={() => []} onActive={() => undefined}
      actions={({ targets, notify }) => <><span className="muted">{suite.code}　{suite.cases.toLocaleString()}件</span>{canEdit && <>
        <button onClick={() => setAdding(true)}>仕様を追加…</button>
        <button disabled={targets.size === 0} onClick={() => void api<{ removed: number }>('POST', `${base}/items/batchUpdate`, { body: { removeIds: [...targets] } }).then(({ removed }) => { notify({ text: `${removed.toLocaleString()}行を外しました`, tone: 'info' }); changed() }, (err: unknown) => notify({ text: messageOf(err), tone: 'warn' }))}>外す</button>
        <button onClick={onEdit}>設定…</button></>}</>} />}
    {adding && <SpecPicker projectId={projectId} note="選んだ仕様の、すべてのケースを含めます。後から増えたケースも含みます。一部だけ含めるときは、ケースの表で選んで「計画に追加」を押してください。" onClose={() => setAdding(false)} onPick={async (addSpecIds) => { await api('POST', `${base}/items/batchUpdate`, { body: { addSpecIds } }); setAdding(false); changed() }} />}
  </>} />
}
