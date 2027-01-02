import { type CellValue, type ColumnDef, formatCell, hasRole, type ProjectRole, ruleOf, UNSET, type Values } from '@pws/shared'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import { api, ApiError } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { canLeave, useUnsaved } from '../leave'
import { ColumnDefs } from '../table/ColumnDefs'
import type { RowConflict } from '../table/ConflictDialog'
import { type Cells, type Pending, TableStore } from '../table/store'
import { type TableColumn, TableEditor } from '../table/TableEditor'
import { Revisions, Usages } from '../cases/Revisions'
import { useLoad } from '../useLoad'
import { Panes, Workspace } from '../workspace/Workspace'

interface SharedSet { id: string; code: string; name: string; columns: Omit<ColumnDef, 'role'>[]; version: number; rowCount: number }
interface Row { id: string; key: string; environmentId: string | null; values: Values; version: number }
interface Env { id: string; name: string }
const ALL = '全環境'
const text = (v: string): CellValue => ({ k: 'text', v })

/** S50 共通資産のうち、共通データ */
export function SharedData({ projectId, role, rowHeight, head }: { head?: ReactNode; projectId: string; role: ProjectRole; rowHeight: number }): ReactNode {
  const base = `/projects/${projectId}`
  const canEdit = hasRole(role, 'designer')
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [sets, envs] = await Promise.all([api<{ items: SharedSet[] }>('GET', `${base}/shared-data`, { signal }), api<{ items: Env[] }>('GET', `${base}/environments`, { signal })])
    return { sets: sets.items, envs: envs.items }
  }, [base]))
  const [selected, setSelected] = useState<string>()
  const [tab, setTab] = useState<'rows' | 'columns' | 'usages' | 'revisions' | 'new'>('rows')
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  const set = data.sets.find((s) => s.id === selected) ?? data.sets[0]
  const go = (next: () => void): void => { if (canLeave()) next() }
  const left = (
    <>
      {head}
      <div className="tree-tools"><b>共通データ</b>{canEdit && <button onClick={() => go(() => setTab('new'))}>＋追加</button>}</div>
      <div role="listbox" aria-label="共通データ">
        {data.sets.map((s) => (
          <button key={s.id} role="option" aria-selected={s.id === set?.id && tab !== 'new'} className={`tree-item ${s.id === set?.id && tab !== 'new' ? 'on' : ''}`} onClick={() => go(() => { setSelected(s.id); setTab('rows') })}>
            <span>{s.name}</span><small>{s.rowCount.toLocaleString()}</small>
          </button>
        ))}
      </div>
    </>
  )
  const center = (): ReactNode => {
    if (tab === 'new' || (!set && canEdit)) {
      return (
        <div className="page">
          <h2>共通データの追加</h2>
          <p className="muted">得意先や商品など、複数のケースで使う値をまとめます。ケースからは <code>{'${shared.コード.行の名前.列の参照名}'}</code> で参照します。</p>
          <Form className="form line" submit="追加する" onSubmit={async (v) => {
            const { id } = await api<{ id: string }>('POST', `${base}/shared-data`, { body: v })
            setSelected(id)
            setTab('columns')
            reload()
          }}>
            {(issue) => <>
              <Field label="コード" hint="英字で始まる英数字。例: customer" issue={issue('code')}>{(p) => <input {...p} name="code" required />}</Field>
              <Field label="名称" hint="例: 得意先" issue={issue('name')}>{(p) => <input {...p} name="name" required />}</Field>
            </>}
          </Form>
        </div>
      )
    }
    if (!set) return <p className="empty">共通データがまだありません</p>
    return (
      <>
        <div className="tabs" role="tablist" aria-label="共通データの内容">
          <button role="tab" aria-selected={tab === 'rows'} onClick={() => tab !== 'rows' && go(() => setTab('rows'))}>データ</button>
          <button role="tab" aria-selected={tab === 'columns'} onClick={() => tab !== 'columns' && go(() => setTab('columns'))}>列の定義</button>
          <button role="tab" aria-selected={tab === 'usages'} onClick={() => go(() => setTab('usages'))}>利用箇所</button>
          <button role="tab" aria-selected={tab === 'revisions'} onClick={() => go(() => { reload(); setTab('revisions') })}>版の履歴</button>
          <span className="push muted"><code>{`\${shared.${set.code}.行の名前.列の参照名}`}</code></span>
        </div>
        {tab === 'columns'
          ? <SetColumns key={`${set.id}/${set.version}`} base={base} set={set} canEdit={canEdit} onSaved={reload} />
          : tab === 'usages' ? <div className="page"><Usages path={`${base}/shared-data/${set.id}`} /></div>
          : tab === 'revisions' ? <div className="page"><Revisions key={set.version} type="shared" path={`${base}/shared-data/${set.id}`} version={set.version} canEdit={canEdit} onRestored={reload} /></div>
          : <SetRows key={`${set.id}/${JSON.stringify(set.columns)}`} {...{ base, set, canEdit, rowHeight }} envs={data.envs} onSaved={reload} />}
      </>
    )
  }
  return <Workspace storageKey="shared" left={left}><Panes center={<><ErrorNote error={error} />{center()}</>} /></Workspace>
}

function SetColumns({ base, set, canEdit, onSaved }: { base: string; set: SharedSet; canEdit: boolean; onSaved: () => void }): ReactNode {
  const initial = useMemo(() => set.columns.map((c): ColumnDef => ({ ...c, role: 'input' })), [set.columns])
  const [columns, setColumns] = useState(initial)
  const [error, setError] = useState<unknown>()
  const dirty = columns !== initial
  useUnsaved(dirty ? 1 : 0)
  return (
    <div className="page">
      <h2>{set.name}の列</h2>
      <ColumnDefs columns={columns} onChange={setColumns} saved={new Set(set.columns.map((c) => c.key))} withRole={false} issues={error instanceof ApiError ? error.issues : []} readOnly={!canEdit} />
      <ErrorNote error={error} />
      {canEdit && <button className="primary" disabled={!dirty} onClick={() => {
        api('PATCH', `${base}/shared-data/${set.id}`, { version: set.version, body: { columns: columns.map(({ role: _, ...c }) => c) } }).then(onSaved, setError)
      }}>列の定義を保存</button>}
    </div>
  )
}

function SetRows({ base, set, canEdit, rowHeight, onSaved, ...props }: { base: string; set: SharedSet; envs: Env[]; canEdit: boolean; rowHeight: number; onSaved: () => void }): ReactNode {
  const path = `${base}/shared-data/${set.id}/rows`
  // 保存後の件数の読み直しで、編集中の表を作り直さない
  const [envs] = useState(props.envs)
  const envName = useMemo(() => new Map(envs.map((e) => [e.id, e.name])), [envs])
  const toCells = useCallback((r: Row): Cells => ({ ...r.values, key: text(r.key), environment: text(r.environmentId ? envName.get(r.environmentId) ?? '（保管済みの環境）' : ALL) }), [envName])
  const { data: store, error } = useLoad(useCallback(async (signal: AbortSignal) => {
    const s = new TableStore({})
    s.load((await api<{ items: Row[] }>('GET', path, { signal })).items.map((r) => ({ id: r.id, version: r.version, cells: toCells(r) })))
    return s
  }, [path, toCells]))
  const columns = useMemo((): TableColumn<object>[] => [
    { key: 'key', title: '行の名前', width: 120, frozen: true, rule: { type: 'text', plain: true, required: true } },
    { key: 'environment', title: '環境', width: 100, frozen: true, rule: { type: 'select', options: [ALL, ...envs.map((e) => e.name)] } },
    ...set.columns.map((c) => ({ key: c.key, title: c.title, width: 130, rule: ruleOf(c), sensitive: c.sensitive })),
  ], [set.columns, envs])
  const fromCells = (cells: Cells): { key?: string; environmentId?: string | null; values: Values } => {
    const { key, environment, ...values } = cells
    const env = environment && formatCell(environment)
    const known = env === undefined || env === '' || env === ALL || envs.some((e) => e.name === env)
    if (!known) throw new ApiError(400, 'VALIDATION_FAILED', `環境「${env}」は登録されていません。何も保存していません`)
    return { values, ...(key && { key: formatCell(key, { type: 'text', plain: true }) }), ...(environment && { environmentId: envs.find((e) => e.name === env)?.id ?? null }) }
  }
  const save = async (p: Pending, key: string): Promise<Record<string, number>> =>
    (await api<{ versions: Record<string, number> }>('POST', `${path}/batchUpdate`, {
      headers: { 'idempotency-key': key },
      body: { creates: p.creates.map((c) => ({ id: c.id, key: '', environmentId: null, ...fromCells(c.cells) })), updates: p.updates.map(({ cells, ...u }) => ({ ...u, ...fromCells(cells) })), deletes: p.deletes },
    })).versions
  if (!store) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  return (
    <TableEditor
      {...{ store, columns, rowHeight, canEdit, onSaved }} name={set.name} csv={{ keys: ['key', 'environment'] }} settingsKey={`columns.${set.id}`} onSave={save} onActive={() => {}}
      copyCells={(cells) => ({ ...cells, key: text(`${formatCell(cells.key ?? UNSET, { type: 'text', plain: true })}-2`) })}
      readConflicts={(current) => (current as { id: string; current: Row | null }[]).map((c): RowConflict => ({ id: c.id, current: c.current && { version: c.current.version, cells: toCells(c.current) } }))}
      empty={set.columns.length === 0 ? '先に「列の定義」で列を追加してください' : '「行追加」か、Excelからの貼り付けで追加できます。環境を選ぶと、その環境だけの値になります'}
    />
  )
}
