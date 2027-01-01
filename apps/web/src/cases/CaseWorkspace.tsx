import { type CellValue, type ColumnDef, type Definition, formatCell, hasRole, parseCell, type ProjectRole, UNSET, validateCell } from '@pws/shared'
import { type FocusEvent, type FormEvent, type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { api, ApiError } from '../api'
import { ErrorNote } from '../form'
import { canLeave, useUnsaved } from '../leave'
import { usePersisted } from '../persist'
import { ColumnDefs } from '../table/ColumnDefs'
import type { RowConflict } from '../table/ConflictDialog'
import { RefPicker } from '../table/RefPicker'
import { type Cells, type TableRow, TableStore } from '../table/store'
import { ISSUE_TEXT, type TableColumn, TableEditor } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { Coverage } from '../quality/Coverage'
import { VERDICT_TEXT, VerdictBadge } from '../Verdict'
import { causeText, RecordSelected } from './Records'
import { Panes, Workspace } from '../workspace/Workspace'
import { type Case, caseColumns, type CaseState, getCases, NO_RESULT, queryStates, saveCases, type Spec, toCells } from './api'
import { CsvTools } from './CsvTools'
import { ResultPanel } from './ResultPanel'
import { RunControls } from './RunControls'
import { useRunEvents } from './runEvents'
import { Generate } from './Generate'
import { type Edited, SpecTree } from './SpecTree'
import { AddToPlan } from '../plans/AddToPlan'
import { CaseConditions, LinkConditions, useLinks } from '../quality/LinkConditions'
import { ScenarioProgress } from '../scenario/ScenarioProgress'
import { Revisions, type Usage, Usages } from './Revisions'
import { type SpecKind, Steps } from './Steps'

type State = Omit<CaseState, 'id'>
export type CaseRow = TableRow<State>
/** 最新結果が、現在の内容ではなく編集前の内容に対するものか。未保存の編集も含める */
export const isStale = (r: CaseRow): boolean => r.state.attempts > 0 && !r.state.running && (r.state.stale || (r.saved !== null && r.saved !== r.cells))

const TAB_TEXT = { progress: '進行状況', cases: 'ケース', steps: '手順と検証', columns: '列の定義', coverage: '網羅性', usages: '利用箇所', revisions: '版の履歴' }
type Tab = keyof typeof TAB_TEXT
const TABS: Record<SpecKind, Tab[]> = {
  integration: ['cases', 'steps', 'columns', 'coverage', 'revisions'], scenario: ['cases', 'progress', 'steps', 'columns', 'coverage', 'revisions'], procedure: ['steps', 'columns', 'usages', 'revisions'],
}

export function CaseWorkspace({ projectId, role, rowHeight, specId, caseId, onSelect, kind = 'integration', head }: { kind?: SpecKind; /** 進行状況を開くケース */ caseId?: string | undefined; /** ツリーの上に置くもの */ head?: ReactNode; projectId: string; role: ProjectRole; rowHeight: number; specId: string | undefined; onSelect: (id: string | undefined, replace?: boolean) => void }): ReactNode {
  const canEdit = hasRole(role, 'designer')
  const [refresh, setRefresh] = useState(0)
  const [tab, setTab] = useState<Tab>(caseId ? 'progress' : TABS[kind][0]!)
  const [watching, setWatching] = useState(caseId)
  // 画面の中で選んだケースを、URL に残る古いケースへ戻さない
  const [routed, setRouted] = useState(caseId)
  if (caseId !== routed) { setRouted(caseId); if (caseId) { setWatching(caseId); setTab('progress') } }
  const { data, error, reload } = useLoad(useCallback(
    async (signal: AbortSignal) => (specId ? api<Spec>('GET', `/projects/${projectId}/specs/${specId}`, { signal }) : null), [projectId, specId],
  ))
  // 切り替え中に、前の仕様を編集できる状態で残さない
  const loaded = data?.id === specId ? data : undefined
  // 名称や場所だけを変えたときは、編集中の内容を残したまま版だけを進める。ほかの人の変更が間に入っていれば進めず、保存のときに示す
  const [renamed, setRenamed] = useState<Renamed>()
  const spec = useMemo(() => (loaded && renamed?.id === loaded.id && renamed.from === loaded.version ? { ...loaded, ...renamed.now } : loaded), [loaded, renamed])
  const edited = (r: Edited): void => { if (spec?.id === r.id && spec.version === r.from) setRenamed({ id: r.id, from: loaded!.version, now: r.now }) }
  const saved = (): void => { reload(); setRefresh((n) => n + 1) }
  const missing = error instanceof ApiError && error.status === 404
  const content = (): ReactNode => {
    if (!spec) return <Panes center={error && !missing ? <ErrorNote error={error} /> : <p className="empty">{missing ? 'この仕様は見つかりません。左のツリーから選び直してください' : specId ? '読み込んでいます…' : '左のツリーから選んでください'}</p>} />
    const tabs = (
      <div className="tabs" role="tablist" aria-label="仕様の内容">
        {TABS[kind].map((id) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => { if (tab !== id && ((defining(tab) && defining(id)) || canLeave())) setTab(id) }}>{TAB_TEXT[id]}</button>)}
        <span className="push muted">{spec.code}</span>
      </div>
    )
    if (tab === 'progress') return <ScenarioProgress key={spec.id} {...{ projectId, spec, role, tabs }} caseId={watching} onWatch={setWatching} />
    if (tab === 'coverage') return <Coverage key={spec.id} {...{ projectId, tabs }} specId={spec.id} />
    if (tab === 'usages') return <Panes center={<>{tabs}<div className="page"><Usages path={`/projects/${projectId}/specs/${spec.id}`} /></div></>} />
    if (tab === 'revisions') return <Panes center={<>{tabs}<div className="page"><Revisions key={spec.version} type="spec" path={`/projects/${projectId}/specs/${spec.id}`} version={spec.version} canEdit={canEdit} onRestored={saved} /></div></>} />
    if (tab !== 'cases') return <Panes center={<>{tabs}<DefinitionEditor key={`${spec.id}/${loaded!.version}`} {...{ projectId, spec, canEdit, tab, kind }} onSaved={saved} /></>} />
    return <SpecCases key={`${spec.id}/${loaded!.version}`} {...{ projectId, spec, rowHeight, canEdit, tabs }} role={role} onChanged={() => setRefresh((n) => n + 1)} onWatch={(id) => { if (canLeave()) { setWatching(id); setTab('progress') } }} />
  }
  return <Workspace storageKey={kind} left={<>{head}<SpecTree {...{ projectId, canEdit, refresh, kind }} onSelect={(id, replace) => { setWatching(undefined); onSelect(id, replace) }} selected={specId} onEdited={edited} /></>}>{content()}</Workspace>
}

interface Renamed { id: string; from: number; now: Edited['now'] }
const defining = (tab: Tab): boolean => tab === 'steps' || tab === 'columns'

/** 手順と列をまとめて編集する。操作を追加すると列も増えるため、保存も一度に行う */
function DefinitionEditor({ projectId, spec, canEdit, tab, kind, onSaved }: { kind: SpecKind; projectId: string; spec: Spec; canEdit: boolean; tab: 'steps' | 'columns'; onSaved: () => void }): ReactNode {
  const usagePath = kind === 'procedure' ? `/projects/${projectId}/specs/${spec.id}/usages` : undefined
  const loadUsages = useCallback(async (signal: AbortSignal) => (usagePath ? (await api<{ items: Usage[] }>('GET', usagePath, { signal })).items : []), [usagePath])
  const usages = useLoad(loadUsages).data ?? []
  const saved = useMemo<Definition>(() => ({ columns: spec.columns, steps: spec.steps }), [spec.columns, spec.steps])
  const [saving, setSaving] = useState(false)
  const [def, setDef] = useState(saved)
  const [error, setError] = useState<unknown>()
  const dirty = def !== saved
  useUnsaved(dirty ? 1 : 0)
  const removed = spec.columns.filter((c) => !def.columns.some((x) => x.key === c.key))
  const save = async (): Promise<void> => {
    if (removed.length > 0 && !confirm(`${removed.map((c) => c.title).join('、')} の列を外しますか？ 入力済みの値は残り、同じ参照名で列を作り直すと戻ります`)) return
    setError(undefined)
    setSaving(true)
    try {
      await api('PUT', `/projects/${projectId}/specs/${spec.id}/definition`, { version: spec.version, body: def })
      onSaved()
    } catch (err) {
      setError(err)
      setSaving(false)
    }
  }
  const setColumns = (columns: ColumnDef[]): void => {
    // 保存前に参照名を変えたら、手順の参照も合わせる
    const renamed = def.columns.length === columns.length ? def.columns.findIndex((c, i) => c.key !== columns[i]!.key && !columns.some((x) => x.key === c.key)) : -1
    const rename = (text: string): string => text.replaceAll(new RegExp(`"path":"(input|expected)\\.${def.columns[renamed]!.key}"`, 'g'), `"path":"$1.${columns[renamed]!.key}"`)
    setDef({ columns, steps: renamed < 0 ? def.steps : JSON.parse(rename(JSON.stringify(def.steps))) as Definition['steps'] })
  }
  const issues = error instanceof ApiError ? error.issues : []
  const hidden = issues.some((i) => i.path.startsWith(tab === 'steps' ? 'columns.' : 'steps.'))
  return (
    <div className="page" inert={saving} aria-busy={saving}>
      {canEdit && <div className="line">
        <button className="primary" disabled={!dirty} onClick={() => void save()}>手順と列を保存</button><button disabled={!dirty} onClick={() => setDef(saved)}>変更を取り消す</button>
        {dirty && <span className="muted">保存していない変更があります</span>}
        {usages.length > 0 && <span className="bad">保存すると、この共通手順を使う{usages.length}件に反映されます（{usages.slice(0, 3).map((u) => u.name).join('、')}{usages.length > 3 && ' ほか'}）。開始した計画は変わりません</span>}
      </div>}
      <ErrorNote error={error} />
      {hidden && <p className="bad">「{tab === 'steps' ? '列の定義' : '手順と検証'}」に誤りがあります</p>}
      {tab === 'steps' ? <Steps {...{ projectId, def, canEdit, issues, kind }} specId={spec.id} onChange={setDef} /> : <>
        {kind === 'procedure' ? <p className="muted">呼び出す側から受け取る値です。</p> : <p className="muted">ケースID・名称・タグ・備考は、どの仕様にもあります。型や選択肢を変えると、入力済みの値を新しい型で読み直します。読めない値は元の文字のまま残ります。</p>}
        <ColumnDefs columns={def.columns} onChange={setColumns} saved={new Set(spec.columns.map((c) => c.key))} withRole={kind !== 'procedure'} issues={issues} readOnly={!canEdit} />
      </>}
    </div>
  )
}

/** 入力する列を画面の外へ押し出さないよう、末尾に置く */
const CAUSE_COLUMN: TableColumn<State> = { key: 'cause', title: '失敗の原因', width: 150, rule: { type: 'text' }, text: (r) => causeText(r.state), render: (r) => causeText(r.state) }
const RESULT_COLUMNS: TableColumn<State>[] = [
  { key: 'latest', title: '最新結果', width: 106, frozen: true, rule: { type: 'text' }, text: (r) => VERDICT_TEXT(r.state.latest), render: (r) => <VerdictBadge verdict={r.state.latest} manual={r.state.manual} status={r.state.status} stale={isStale(r)} environment={r.state.environment} /> },
  { key: 'first', title: '初回', width: 74, rule: { type: 'text' }, text: (r) => VERDICT_TEXT(r.state.first), render: (r) => <VerdictBadge verdict={r.state.first} /> },
]
const FILTERS = [
  ...(['FAIL', 'ERROR', 'PASS', 'PENDING'] as const).map((v) => ({ key: v, label: VERDICT_TEXT(v), match: (r: CaseRow) => r.state.latest === v })),
  // 結果が不明、または合否を人が決める必要のあるもの
  { key: 'REVIEW', label: '要確認', match: (r: CaseRow) => r.state.latest === 'REVIEW' || r.state.status === 'RECONCILE' },
]
const readConflicts = (current: unknown): RowConflict[] =>
  (current as { id: string; current: Case | null }[]).map((c) => ({ id: c.id, current: c.current && { version: c.current.version, cells: toCells(c.current) } }))
const copyCells = (cells: Cells): Cells => ({ ...cells, code: { k: 'text', v: `${cells.code?.k === 'text' ? cells.code.v : ''}-複製` } })
const CHUNK = 1000

function SpecCases({ projectId, spec, rowHeight, canEdit, role, tabs, onChanged, onWatch }: {
  onWatch: (caseId: string) => void
  projectId: string; spec: Spec; rowHeight: number; canEdit: boolean; role: ProjectRole; tabs: ReactNode; onChanged: () => void
}): ReactNode {
  const base = `/projects/${projectId}/specs/${spec.id}`
  const [store, setStore] = useState(() => new TableStore<State>(NO_RESULT))
  const [progress, setProgress] = useState<{ done: number; total: number } | null>({ done: 0, total: 0 })
  const [error, setError] = useState<unknown>()
  const [round, setRound] = useState(0)
  const [activeId, setActiveId] = useState<string>()
  /** 生成した行と、その生成の条件。保存のときに一緒に記録する */
  const [origins] = useState(() => new Map<string, string>())
  const columns = useMemo(() => [...caseColumns(spec.columns, RESULT_COLUMNS), CAUSE_COLUMN], [spec.columns])

  // 先頭から順に表示し、残りを裏で読み込む
  useEffect(() => {
    const abort = new AbortController()
    const load = async (): Promise<void> => {
      const states = await queryStates(base, abort.signal)
      const target = new TableStore<State>(NO_RESULT)
      setStore(target)
      const chunks = Array.from({ length: Math.ceil(states.length / CHUNK) }, (_, i) => states.slice(i * CHUNK, (i + 1) * CHUNK))
      const fetchChunk = (c: CaseState[]): Promise<Case[]> => getCases(base, c.map((s) => s.id), abort.signal)
      let done = 0
      for (let i = 0; i < chunks.length; i += 3) {
        const group = chunks.slice(i, i + 3)
        const loaded = await Promise.all(group.map(fetchChunk))
        const byId = new Map(loaded.flat().map((c) => [c.id, c]))
        if (abort.signal.aborted) return
        target.load(group.flat().flatMap(({ id, ...state }) => { const c = byId.get(id); return c ? [{ id, version: c.version, cells: toCells(c), state }] : [] }))
        done += group.flat().length
        setProgress({ done, total: states.length })
      }
      setProgress(null)
    }
    load().catch((err: unknown) => { if (!abort.signal.aborted) setError(err) })
    return () => abort.abort()
  }, [base, round])

  const asked = useRef(0)
  const refreshStates = useCallback(async () => {
    const no = ++asked.current
    const states = await queryStates(base)
    // 後から始めた取得が先に終わっていたら、古い状態で上書きしない
    if (no < asked.current) return
    store.setStates(new Map(states.map(({ id, ...s }) => [id, s])))
  }, [base, store])
  // 実行の変化が届くたびに、結果の列と下の詳細を取り直す
  const tick = useRunEvents(projectId, refreshStates)
  const { rows, dirty } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const active = rows.find((r) => r.id === activeId)
  const links = useLinks(projectId, spec.id)
  const none = <p className="empty">ケースを選択してください</p>

  if (error) return <Panes center={<>{tabs}<ErrorNote error={error} /><p><button onClick={() => { setError(undefined); setRound((n) => n + 1) }}>読み込み直す</button></p></>} />
  return (
    <Panes
      center={<>
        {tabs}
        <TableEditor
          key={round} {...{ store, columns, rowHeight, canEdit, readConflicts, copyCells }} name={spec.name} settingsKey={`columns.${spec.id}`} filters={FILTERS}
          loading={progress ? `読み込み中 ${progress.done.toLocaleString()} / ${progress.total.toLocaleString()}件` : undefined}
          empty={canEdit ? '「行追加」か、Excelからの貼り付けでケースを追加できます' : 'ケースがまだありません'}
          onSave={(pending, key) => saveCases(base, pending, key, origins)} onSaved={() => { onChanged(); void refreshStates().catch(() => {}) }} onActive={setActiveId}
          actions={(a) => hasRole(role, 'executor') && <><RunControls {...{ projectId, rows, tick }} specId={spec.id} scenario={spec.kind === 'scenario'} actions={a} busy={progress !== null} /><RecordSelected projectId={projectId} actions={a} attemptOf={(id) => rows.find((r) => r.id === id)?.state.attemptId} onDone={() => undefined} /></>}
          tools={(a) => <>{canEdit && <><AddToPlan projectId={projectId} actions={a} /><LinkConditions {...{ projectId, links }} specId={spec.id} actions={a} /><Generate {...{ projectId, store, origins }} spec={spec} active={active} actions={a} busy={progress !== null} /></>}<CsvTools {...{ projectId, store, columns, dirty, canEdit }} specId={spec.id} actions={a} busy={progress !== null} /></>}
        />
      </>}
      right={active ? <CaseDetail conditions={<CaseConditions links={links} caseId={active.id} />} projectId={projectId} columns={columns} row={active} canEdit={canEdit} onEdit={(col, value) => store.edit('セルの編集', [{ id: active.id, col, value }])} /> : none}
      bottom={active ? <ResultPanel key={active.id} projectId={projectId} row={active} columns={columns} {...{ role, tick }} onChanged={() => void refreshStates().catch(() => {})} onRestored={canEdit && dirty === 0 ? () => setRound((n) => n + 1) : undefined}
        {...(spec.kind === 'scenario' && { onWatch: () => onWatch(active.id) })} /> : none}
    />
  )
}

function CaseDetail({ projectId, columns, row, canEdit, onEdit, conditions }: { conditions: ReactNode; projectId: string; columns: readonly TableColumn<State>[]; row: CaseRow; canEdit: boolean; onEdit: (col: string, value: CellValue) => void }): ReactNode {
  const [showEmpty, setShowEmpty] = usePersisted('detail.showEmpty', true)
  const group = (title: string, tone: 'input' | 'expected' | undefined): ReactNode => {
    const list = columns.filter((c) => !c.render && c.tone === tone && (showEmpty || c.rule.required || (row.cells[c.key] ?? UNSET).k !== 'unset'))
    return list.length > 0 && (
      <fieldset disabled={!canEdit}>
        <legend className={tone ? `tone-${tone}` : ''}>{title}</legend>
        {list.map((c) => {
          const value = row.cells[c.key] ?? UNSET
          const issue = validateCell(value, c.rule)
          const text = formatCell(value, c.rule)
          // 入力欄は改行などを変形することがあるため、利用者が入力したときだけ反映する
          const field = {
            defaultValue: text, 'aria-invalid': issue !== undefined, placeholder: '未設定', 'aria-label': c.title,
            onInput: (e: FormEvent<HTMLElement>) => { e.currentTarget.dataset.touched = '1' },
            onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
              e.preventDefault()
              e.currentTarget.blur()
            },
            onBlur: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
              if (e.target.dataset.touched && e.target.value !== text) onEdit(c.key, parseCell(e.target.value, c.rule))
            },
          }
          return (
            <div key={c.key} className="field">
              <span title={c.title}>{c.title}{c.rule.required && <em>*</em>}</span>
              <div className="input">
                {c.rule.options ? <input key={`${row.id}:${text}`} list={`opt-${c.key}`} {...field} /> : <textarea key={`${row.id}:${text}`} rows={1} {...field} />}
                {!c.rule.plain && canEdit && <RefPicker projectId={projectId} label={c.title} onPick={(path) => onEdit(c.key, { k: 'ref', path })} />}
              </div>
              {c.rule.options && <datalist id={`opt-${c.key}`}>{c.rule.options.map((o) => <option key={o} value={o} />)}</datalist>}
              {issue && <small className="err">{ISSUE_TEXT[issue]}</small>}
            </div>
          )
        })}
      </fieldset>
    )
  }
  return (
    <div className="detail">
      <header>
        <b>{formatCell(row.cells.code ?? UNSET, { type: 'text', plain: true }) || '（ID未設定）'}</b>
        <label className="check"><input type="checkbox" checked={!showEmpty} onChange={(e) => setShowEmpty(!e.target.checked)} />未設定を隠す</label>
        <VerdictBadge verdict={row.state.latest} manual={row.state.manual} status={row.state.status} stale={isStale(row)} />
      </header>
      {group('ケース', undefined)}
      {group('入力値', 'input')}
      {group('期待値', 'expected')}
      {conditions}
    </div>
  )
}
