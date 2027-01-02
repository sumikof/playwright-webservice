import { type CellValue, formatCell, hasRole, type ProjectRole, UNSET } from '@pws/shared'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import { api, ApiError } from '../api'
import { ErrorNote } from '../form'
import { canLeave } from '../leave'
import type { RowConflict } from '../table/ConflictDialog'
import { type Cells, type Pending, type TableRow, TableStore } from '../table/store'
import { type TableColumn, TableEditor } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'
import { Panes, Workspace } from '../workspace/Workspace'
import { Coverage } from './Coverage'
import { type Condition, loadConditions, loadLinks, loadRequirements, loadSpecs, type Requirement, setLinks, type SpecItem } from './api'

type Common = { projectId: string; canEdit: boolean; rowHeight: number }
const text = (v: string | null | undefined): CellValue => (v ? { k: 'text', v } : UNSET)
const plain = { type: 'text', plain: true } as const
const read = (cells: Cells, key: string): string => formatCell(cells[key] ?? UNSET, plain).trim()
const VIEWS = { conditions: '観点', requirements: '要求', coverage: '網羅性' } as const
export const TECHNIQUES = ['同値分割', '境界値', 'デシジョンテーブル', '組合せ', '状態遷移', '業務フロー', '経験にもとづく']

/** S50 共通資産のうち、要求と観点 */
export function Quality({ projectId, role, rowHeight, head }: { projectId: string; role: ProjectRole; rowHeight: number; head: ReactNode }): ReactNode {
  const [view, setView] = useState<keyof typeof VIEWS>('conditions')
  const common = { projectId, rowHeight, canEdit: hasRole(role, 'designer') }
  const left = <>
    {head}
    <div role="listbox" aria-label="要求・観点">
      {Object.entries(VIEWS).map(([k, v]) => <button key={k} role="option" aria-selected={view === k} className={`tree-item ${view === k ? 'on' : ''}`} onClick={() => { if (k !== view && canLeave()) setView(k as keyof typeof VIEWS) }}><span>{v}</span></button>)}
    </div>
    <p className="muted pad">要求は、確かめるべき仕様です。観点は、それを確かめるための見方で、ケースと結び付けて網羅性を測ります。</p>
  </>
  return <Workspace storageKey="quality" left={left}>{view === 'coverage' ? <Coverage projectId={projectId} /> : view === 'conditions' ? <Conditions {...common} /> : <Requirements {...common} />}</Workspace>
}

const EXCLUDED: TableColumn<object> = { key: 'excludedReason', title: '対象外の理由', width: 200, rule: plain }
/** 列の説明は、表の下に1行で示す */
const NOTE = '「対象外の理由」を入れた行は、網羅性の分母から除きます。'

/** コードで書かれた参照を、IDに変える。見つからなければ保存しない */
const resolver = (title: string, byCode: ReadonlyMap<string, string>) => (code: string): string | null => {
  if (code === '') return null
  const id = byCode.get(code)
  if (!id) throw new ApiError(400, 'VALIDATION_FAILED', `${title}「${code}」が見つかりません。何も保存していません`)
  return id
}
async function send<F>(path: string, p: Pending, key: string, toFields: (cells: Cells) => F, pick: (cells: Cells, fields: F) => Partial<F>): Promise<Record<string, number>> {
  return (await api<{ versions: Record<string, number> }>('POST', `${path}/batchUpdate`, {
    headers: { 'idempotency-key': key },
    body: { creates: p.creates.map((c) => ({ id: c.id, ...toFields(c.cells) })), updates: p.updates.map(({ id, version, cells }) => ({ id, version, ...pick(cells, toFields(cells)) })), deletes: p.deletes },
  })).versions
}
const copyCells = (cells: Cells): Cells => ({ ...cells, code: text(`${read(cells, 'code')}-2`) })

function Requirements({ projectId, canEdit, rowHeight }: Common): ReactNode {
  const path = `/projects/${projectId}/requirements`
  const { data, error } = useLoad(useCallback(async (signal: AbortSignal) => {
    const rows = await loadRequirements(projectId, signal)
    const codes = new Map(rows.map((r) => [r.id, r.code]))
    const store = new TableStore({})
    store.load(rows.map((r) => ({ id: r.id, version: r.version, cells: requirementCells(r, codes) })))
    return store
  }, [projectId]))
  const columns = useMemo((): TableColumn<object>[] => [
    { key: 'code', title: 'コード', width: 110, frozen: true, rule: { ...plain, required: true } }, { key: 'title', title: '要求', width: 320, rule: { ...plain, required: true } },
    { key: 'parent', title: '上位の要求', width: 110, rule: plain }, { key: 'body', title: '内容', width: 360, rule: plain }, EXCLUDED,
  ], [])
  if (!data) return <Panes center={error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>} />
  const save = (p: Pending, key: string): Promise<Record<string, number>> => {
    const rows = data.getSnapshot().rows
    const parent = resolver('上位の要求', new Map(rows.map((r) => [read(r.cells, 'code'), r.id])))
    const keys = { code: 'code', title: 'title', body: 'body', parentId: 'parent', excludedReason: 'excludedReason' } as const
    return send(path, p, key, (c) => ({ code: read(c, 'code'), title: read(c, 'title'), body: read(c, 'body'), parentId: parent(read(c, 'parent')), excludedReason: read(c, 'excludedReason') || null }), (c, f) => only(f, c, keys))
  }
  return <Panes center={<TableEditor {...{ rowHeight, canEdit, columns, copyCells }} store={data} name="要求" csv={{ keys: ['code'] }} settingsKey="columns.requirements" onSave={save} onActive={() => {}}
    readConflicts={(current) => conflicts<Requirement>(current, (r) => requirementCells(r, new Map(data.getSnapshot().rows.map((x) => [x.id, read(x.cells, 'code')]))))}
    empty={`「行追加」か、Excelからの貼り付けで追加できます。上位の要求は、コードで指定します。${NOTE}`} />} />
}
const requirementCells = (r: Requirement, codes: ReadonlyMap<string, string>): Cells => ({ code: text(r.code), title: text(r.title), body: text(r.body), parent: text(r.parentId && codes.get(r.parentId)), excludedReason: text(r.excludedReason) })
/** 変更した列だけを送る */
const only = <F extends object>(fields: F, cells: Cells, keys: Record<keyof F, string>): Partial<F> => Object.fromEntries(Object.entries(fields).filter(([k]) => Object.hasOwn(cells, keys[k as keyof F]))) as Partial<F>
const conflicts = <T extends { version: number }>(current: unknown, cells: (r: T) => Cells): RowConflict[] => (current as { id: string; current: T | null }[]).map((c) => ({ id: c.id, current: c.current && { version: c.current.version, cells: cells(c.current) } }))

function Conditions({ projectId, canEdit, rowHeight }: Common): ReactNode {
  const [activeId, setActiveId] = useState<string>()
  const { data, error } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [rows, requirements, specs] = await Promise.all([loadConditions(projectId, signal), loadRequirements(projectId, signal), loadSpecs(projectId, signal)])
    const codes = new Map([...requirements, ...specs].map((r) => [r.id, r.code]))
    const store = new TableStore<{ cases: number }>({ cases: 0 })
    store.load(rows.map((r) => ({ id: r.id, version: r.version, cells: conditionCells(r, codes), state: { cases: r.cases } })))
    return { store, requirements, specs, codes }
  }, [projectId]))
  const columns = useMemo((): TableColumn<{ cases: number }>[] => [
    { key: 'code', title: 'コード', width: 110, frozen: true, rule: { ...plain, required: true } }, { key: 'title', title: '観点', width: 320, rule: { ...plain, required: true } },
    { key: 'cases', title: 'ケース', width: 70, rule: plain, text: (r) => String(r.state.cases), render: (r) => (r.state.cases > 0 ? r.state.cases.toLocaleString() : <span className="bad">なし</span>) },
    { key: 'requirement', title: '要求', width: 130, rule: { ...plain, options: data?.requirements.map((r) => r.code) ?? [] } }, { key: 'spec', title: 'テスト仕様', width: 130, rule: { ...plain, options: data?.specs.map((r) => r.code) ?? [] } },
    { key: 'technique', title: '設計技法', width: 140, rule: { ...plain, options: TECHNIQUES } }, EXCLUDED as TableColumn<{ cases: number }>,
  ], [data])
  if (!data) return <Panes center={error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>} />
  const { store, requirements, specs, codes } = data
  const save = (p: Pending, key: string): Promise<Record<string, number>> => {
    const requirement = resolver('要求', new Map(requirements.map((r) => [r.code, r.id])))
    const spec = resolver('テスト仕様', new Map(specs.map((r) => [r.code, r.id])))
    const keys = { code: 'code', title: 'title', technique: 'technique', requirementId: 'requirement', specId: 'spec', excludedReason: 'excludedReason' } as const
    return send(`/projects/${projectId}/conditions`, p, key, (c) => ({
      code: read(c, 'code'), title: read(c, 'title'), technique: read(c, 'technique') || null, requirementId: requirement(read(c, 'requirement')), specId: spec(read(c, 'spec')), excludedReason: read(c, 'excludedReason') || null,
    }), (c, f) => only(f, c, keys))
  }
  return <Panes
    center={<TableEditor {...{ store, rowHeight, canEdit, columns, copyCells }} name="観点" csv={{ keys: ['code'] }} settingsKey="columns.conditions" onSave={save} onActive={setActiveId}
      filters={[{ key: 'none', label: 'ケースなし', match: (r: TableRow<{ cases: number }>) => r.state.cases === 0 && read(r.cells, 'excludedReason') === '' }, { key: 'excluded', label: '対象外', match: (r) => read(r.cells, 'excludedReason') !== '' }]}
      readConflicts={(current) => conflicts<Condition>(current, (r) => conditionCells(r, codes))}
      empty={`「行追加」か、Excelからの貼り付けで追加できます。ケースとは、ケース表の「観点…」で結び付けます。${NOTE}`} />}
    bottom={activeId ? <LinkedCases key={activeId} {...{ projectId, canEdit, specs }} conditionId={activeId} onChanged={(cases) => store.setStates(new Map([[activeId, { cases }]]))} /> : <p className="empty">観点を選択してください</p>}
  />
}
const conditionCells = (r: Condition, codes: ReadonlyMap<string, string>): Cells => ({
  code: text(r.code), title: text(r.title), requirement: text(r.requirementId && codes.get(r.requirementId)), spec: text(r.specId && codes.get(r.specId)), technique: text(r.technique), excludedReason: text(r.excludedReason),
})

/** 観点に結び付いたケースと、その最新の結果 */
function LinkedCases({ projectId, conditionId, canEdit, specs, onChanged }: { projectId: string; conditionId: string; canEdit: boolean; specs: SpecItem[]; onChanged: (cases: number) => void }): ReactNode {
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => loadLinks(projectId, `conditionId=${conditionId}`, signal), [projectId, conditionId]))
  const [failure, setFailure] = useState<unknown>()
  const byId = new Map(specs.map((s) => [s.id, s]))
  return (
    <section className="result" aria-label="結び付いたケース">
      <ErrorNote error={error ?? failure} />
      {data?.length === 0 && <p className="empty">結び付いたケースがありません。ケース表でケースを選び、「観点…」で結び付けます</p>}
      {data && data.length > 0 && <table className="list"><thead><tr><th>テスト仕様</th><th>ケース</th><th>名称</th><th>最新結果</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>{data.map((l) => { const spec = byId.get(l.specId); return (
          <tr key={l.caseId}><td>{spec ? <a href={`#${spec.kind}/${spec.id}`}>{spec.code} {spec.name}</a> : '（保管済み）'}</td><td>{l.code || '（ID未設定）'}</td><td>{l.name}</td><td><VerdictBadge verdict={l.latest} /></td>
            <td>{canEdit && <button aria-label={`${l.code}を観点から外す`} onClick={() => { setLinks(projectId, [conditionId], [l.caseId], false).then(() => { onChanged(data.length - 1); reload() }, setFailure) }}>外す</button>}</td></tr>
        ) })}</tbody></table>}
    </section>
  )
}
