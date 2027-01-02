import {
  candidates, CHAR_KINDS, type CharKind, type CellValue, type ColumnDef, type Expectation, type Factor, formatCell, type Generated, generate, type Generation, GENERATION_VERSION, GenerationError, type GenerationMethod, type Level, parseCell, type Range, ruleOf, UNSET, type Values, type When,
} from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { ErrorNote } from '../form'
import { shortTime } from '../format'
import type { TableStore } from '../table/store'
import type { TableActions } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import type { Spec } from './api'
import type { CaseRow } from './CaseWorkspace'
import { METHOD_TEXT } from './methods'

const METHODS: Record<GenerationMethod, [string, string]> = {
  boundary: [METHOD_TEXT.boundary, '範囲の端とその外側を、1列ずつ試します。ほかの列は代表値のままです'],
  equivalence: [METHOD_TEXT.equivalence, '同じ扱いになる値のまとまりから、代表を1つずつ試します。ほかの列は代表値のままです'],
  decision_table: [METHOD_TEXT.decision_table, '条件の組合せごとに、決めた結果になるかを試します。規則1つにつき1件です'],
  all_combinations: [METHOD_TEXT.all_combinations, '選んだ値の全ての組合せを試します'],
  pairwise: [METHOD_TEXT.pairwise, 'どの2つの列についても、値の全ての組が1度は現れるように、少ない件数で試します'],
  state_transition: [METHOD_TEXT.state_transition, '状態と操作の組ごとに、次の状態になるかを試します'],
}
interface Saved { id: string; method: GenerationMethod; seed: number; algorithmVersion: number; definition: Generation; createdAt: string; actor: string | null; cases: number }
interface Form { method: GenerationMethod; seed: number; base: Values; factors: Factor[]; exclusions: { when: When[]; reason: string }[]; expectations: Expectation[]; ignored: string[]; gaps: boolean; transitions: string; columns: { from: string; event: string; next: string; to: string }; length: 1 | 2; undefined: boolean }
const PREVIEW = 50
const n = (v: number): string => v.toLocaleString()

const toDefinition = (f: Form): Generation => {
  const common = { base: f.base, expectations: f.expectations, ignored: f.ignored }
  if (f.method !== 'state_transition') {
    const varied = new Set(f.factors.map((x) => x.column))
    return { ...common, method: f.method, factors: f.factors, exclusions: f.exclusions, gaps: f.gaps, base: f.method === 'boundary' || f.method === 'equivalence' ? f.base : Object.fromEntries(Object.entries(f.base).filter(([k]) => !varied.has(k))) }
  }
  const { next, ...columns } = f.columns
  const transitions = f.transitions.split('\n').filter((l) => l.trim() !== '').map((l) => { const [from = '', event = '', to = ''] = l.split(/\t|,|、|→/).map((x) => x.trim()); return { from, event, to } })
  return { ...common, method: f.method, transitions, columns: { ...columns, ...(f.length === 2 && { next }) }, length: f.length, undefined: f.undefined, expectations: [] }
}

/** S13 ケース生成。作ったケースは、未保存の行として表に加える */
export function Generate({ projectId, spec, store, active, origins, busy, actions }: { projectId: string; spec: Spec; store: TableStore<CaseRow['state']>; active: CaseRow | undefined; origins: Map<string, string>; busy: boolean; actions: TableActions }): ReactNode {
  const [open, setOpen] = useState(false)
  const apply = (id: string, result: Generated, prefix: string): void => {
    const rows = store.getSnapshot().rows
    const last = Math.max(0, ...rows.map((r) => { const code = r.cells.code?.k === 'text' ? r.cells.code.v : ''; const rest = code.startsWith(prefix) ? code.slice(prefix.length) : ''; return /^\d{1,9}$/.test(rest) ? Number(rest) : 0 }))
    const added = result.cases.map((c, i) => store.newRow({ ...c.values, code: { k: 'text', v: `${prefix}${String(last + i + 1).padStart(3, '0')}` }, name: { k: 'text', v: c.name } }))
    for (const r of added) origins.set(r.id, id)
    store.edit('ケース生成', [], { index: rows.length, rows: added })
    setOpen(false)
    const undecided = result.cases.filter((c) => c.undecided).length
    actions.notify({ text: `${n(added.length)}件を表に加えました。確かめて保存してください（元に戻すこともできます）${undecided > 0 ? `。期待値が未確定の${n(undecided)}件は、値を決めるまで実行できません` : ''}`, tone: undecided > 0 ? 'warn' : 'info' })
  }
  return <>
    <button disabled={busy} title="値の範囲や組合せから、ケースをまとめて作ります" onClick={() => setOpen(true)}>ケース生成…</button>
    {open && <Dialog {...{ projectId, spec }} initial={active?.cells} onClose={() => setOpen(false)} onApply={apply} />}
  </>
}

function Dialog({ projectId, spec, initial, onClose, onApply }: { projectId: string; spec: Spec; initial: Readonly<Values> | undefined; onClose: () => void; onApply: (id: string, result: Generated, prefix: string) => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const path = `/projects/${projectId}/specs/${spec.id}/generations`
  const { data: past } = useLoad(useCallback(async (signal: AbortSignal) => (await api<{ items: Saved[] }>('GET', path, { signal })).items, [path]))
  const inputs = spec.columns.filter((c) => c.role !== 'expected')
  const expected = spec.columns.filter((c) => c.role === 'expected')
  const [form, setForm] = useState<Form>(() => ({
    method: 'boundary', seed: 1, factors: [], exclusions: [], expectations: [], ignored: [], gaps: false, transitions: '', columns: { from: '', event: '', next: '', to: '' }, length: 1, undefined: false,
    base: Object.fromEntries(inputs.flatMap((c) => { const v = initial?.[c.key]; return v && v.k !== 'unset' ? [[c.key, v]] : [] })),
  }))
  const [prefix, setPrefix] = useState('G-')
  /** 前の条件を読み込んだときに、入力欄を作り直す */
  const [round, setRound] = useState(0)
  const [result, setResult] = useState<Generated>()
  const [error, setError] = useState<unknown>()
  const [sending, setSending] = useState(false)
  const [old, setOld] = useState(false)
  const set = (patch: Partial<Form>): void => { setForm((f) => ({ ...f, ...patch })); setResult(undefined); setError(undefined) }
  const state = form.method === 'state_transition'
  const single = form.method === 'boundary' || form.method === 'equivalence'
  const column = (key: string): ColumnDef => spec.columns.find((c) => c.key === key)!

  const load = (s: Saved): void => {
    const d = s.definition
    setForm((f) => ({
      ...f, method: d.method, seed: s.seed, base: d.base, expectations: d.expectations, ignored: d.ignored,
      ...(d.method === 'state_transition'
        ? { transitions: d.transitions.map((t) => [t.from, t.event, t.to].join('\t')).join('\n'), columns: { next: '', ...d.columns } as Form['columns'], length: d.length, undefined: !!d.undefined }
        : { factors: d.factors.filter((x) => spec.columns.some((c) => c.key === x.column)), exclusions: d.exclusions, gaps: !!d.gaps }),
    }))
    setOld(s.algorithmVersion !== GENERATION_VERSION)
    setResult(undefined)
    setError(undefined)
    setRound((r) => r + 1)
  }
  const check = (): void => {
    setError(undefined)
    try { setResult(generate(toDefinition(form), spec.columns, form.seed)) } catch (err) { if (!(err instanceof GenerationError)) throw err; setResult(undefined); setError(err) }
  }
  const apply = async (): Promise<void> => {
    setSending(true)
    try {
      const r = await api<{ id: string } & Generated>('POST', path, { body: { definition: toDefinition(form), seed: form.seed } })
      onApply(r.id, r, prefix)
    } catch (err) { setError(err); setSending(false) }
  }
  const toggle = (c: ColumnDef, on: boolean): void => {
    const keep = (when: When[]): When[] => when.filter((w) => w.column !== c.key)
    if (on) set({ factors: [...form.factors, { column: c.key, levels: candidates(form.method, c) }] })
    else set({ factors: form.factors.filter((f) => f.column !== c.key), exclusions: form.exclusions.map((e) => ({ ...e, when: keep(e.when) })), expectations: form.expectations.map((e) => ({ ...e, when: keep(e.when) })) })
  }
  const undecided = result?.cases.filter((c) => c.undecided).length ?? 0
  return (
    <dialog ref={ref} className="dialog generate" aria-label="ケース生成" onCancel={onClose}>
      <header className="line"><h2>ケース生成</h2>
        {past && past.length > 0 && <select aria-label="これまでの条件" value="" onChange={(e) => load(past.find((p) => p.id === e.target.value)!)}><option value="" disabled>これまでの条件を使う…</option>{past.map((p) => <option key={p.id} value={p.id}>{`${shortTime(p.createdAt)} ${METHODS[p.method][0]}（${n(p.cases)}件）${p.actor ?? ''}`}</option>)}</select>}
        {old && <span className="bad">作り方の規則が変わったため、前と同じケースにならないことがあります</span>}
      </header>
      <div className="scroll">
        <div className="line"><select aria-label="作り方" value={form.method} onChange={(e) => set({ method: e.target.value as GenerationMethod })}>{Object.entries(METHODS).map(([k, [v]]) => <option key={k} value={k}>{v}</option>)}</select><span className="muted">{METHODS[form.method][1]}</span></div>
        {state ? <StateFields key={round} {...{ form, set }} columns={spec.columns} /> : <>
          <h3>変える列</h3>
          <div className="picks">{inputs.map((c) => <label key={c.key} className="check"><input type="checkbox" checked={form.factors.some((f) => f.column === c.key)} onChange={(e) => toggle(c, e.target.checked)} />{c.title}</label>)}</div>
          {form.factors.length > 0 && <table className="list"><thead><tr><th>列</th><th>範囲から候補を出す</th><th>受け付けるはずの値（1行に1つ）</th><th>受け付けないはずの値{!single && form.method !== 'decision_table' && '（1つずつ試します）'}</th></tr></thead>
            <tbody>{form.factors.map((f, i) => <Levels key={`${round}/${f.column}`} column={column(f.column)} method={form.method} levels={f.levels} onChange={(levels) => set({ factors: form.factors.map((x, k) => (k === i ? { ...x, levels } : x)) })} />)}</tbody></table>}
          {form.method === 'decision_table' && <label className="check"><input type="checkbox" checked={form.gaps} onChange={(e) => set({ gaps: e.target.checked })} />どの規則にも当てはまらない組合せも、期待値を未確定としてケースにする</label>}
          {form.factors.length > 0 && <>
            <h3>{form.method === 'decision_table' ? '規則' : '期待値'}</h3>
            <p className="muted">上から順に、最初に当てはまったものを使います。どれにも当てはまらないケースの期待値は「（未確定）」とし、値を決めるまで実行できません。</p>
            {expected.length === 0 ? <p className="muted">この仕様には期待値の列がありません</p> : <>
              <Rules key={`e${round}`} {...{ column }} label="期待値" factors={form.factors} rows={form.expectations} heads={expected.filter((c) => !form.ignored.includes(c.key)).map((c) => c.title)}
                add={() => set({ expectations: [...form.expectations, { when: [], set: {} }] })} onChange={(expectations) => set({ expectations })}
                fields={(row, update, no) => expected.filter((c) => !form.ignored.includes(c.key)).map((c) => <td key={c.key}><ValueInput column={c} label={`期待値${no}の${c.title}`} value={row.set[c.key]} placeholder="（未確定）" onChange={(v) => { const { [c.key]: _, ...rest } = row.set; update({ ...row, set: v.k === 'unset' ? rest : { ...rest, [c.key]: v } }) }} /></td>)} />
              <div className="picks"><small className="muted">確かめない期待値:</small>{expected.map((c) => <label key={c.key} className="check"><input type="checkbox" checked={form.ignored.includes(c.key)} onChange={(e) => set({ ignored: e.target.checked ? [...form.ignored, c.key] : form.ignored.filter((k) => k !== c.key) })} />{c.title}</label>)}</div>
            </>}
            <h3>作らない組合せ</h3>
            <Rules key={`x${round}`} {...{ column }} label="除外" factors={form.factors} rows={form.exclusions} heads={['理由（必須）']} add={() => set({ exclusions: [...form.exclusions, { when: [], reason: '' }] })} onChange={(exclusions) => set({ exclusions })}
              fields={(row, update, no) => <td><input aria-label={`除外${no}の理由`} value={row.reason} onChange={(e) => update({ ...row, reason: e.target.value })} /></td>} />
          </>}
        </>}
        <Base key={`b${round}`} columns={inputs.filter((c) => (state ? !Object.values(form.columns).includes(c.key) : single || !form.factors.some((f) => f.column === c.key)))} base={form.base} onChange={(base) => set({ base })} />
        {form.method === 'pairwise' && <label className="line">組み合わせ方の種 <input type="number" className="short" min={0} max={2147483647} value={form.seed} onChange={(e) => set({ seed: Math.min(2147483647, Math.max(0, Math.trunc(Number(e.target.value) || 0))) })} /><span className="muted">同じ条件と種からは、同じケースになります</span></label>}
        {error instanceof GenerationError ? <p className="bad" role="alert">{error.message}</p> : <ErrorNote error={error} />}
        {result && <Preview {...{ result, undecided }} columns={spec.columns} />}
      </div>
      <div className="line end">
        <label className="left">ケースIDの先頭 <input className="short" value={prefix} maxLength={30} onChange={(e) => setPrefix(e.target.value)} /></label>
        <button onClick={onClose}>やめる</button><button className={result ? '' : 'primary'} onClick={check}>件数を確かめる</button>
        <button className={result ? 'primary' : ''} disabled={!result || result.cases.length === 0 || sending} onClick={() => void apply()}>{sending ? '処理中…' : result ? `${n(result.cases.length)}件を表に加える` : '表に加える'}</button>
      </div>
    </dialog>
  )
}

function Preview({ result, undecided, columns }: { result: Generated; undecided: number; columns: ColumnDef[] }): ReactNode {
  const ref = useRef<HTMLElement>(null)
  // scrollIntoView は Promise を返すことがあり、そのまま返すと後始末の関数とみなされて画面が落ちる
  useEffect(() => { void ref.current?.scrollIntoView({ block: 'start' }) }, [result])
  const used = columns.filter((c) => result.cases.some((r) => r.values[c.key]))
  return (
    <section ref={ref} aria-label="作るケース">
      <h3>作るケース: {n(result.cases.length)}件{undecided > 0 && <span className="bad">　期待値が未確定 {n(undecided)}件</span>}</h3>
      {result.notes.map((t) => <p key={t} className="bad">{t}</p>)}
      {result.excluded.map((e) => <p key={e.reason} className="muted">除外 {n(e.count)}件: {e.reason}</p>)}
      {result.infeasible.length > 0 && <details><summary>除外のために作れない値の組 {n(result.infeasible.length)}件</summary><ul>{result.infeasible.map((t) => <li key={t}>{t}</li>)}</ul></details>}
      <table className="list"><thead><tr><th>#</th><th>名称</th>{used.map((c) => <th key={c.key}>{c.title}</th>)}</tr></thead>
        <tbody>{result.cases.slice(0, PREVIEW).map((r, i) => <tr key={i}><td className="num">{i + 1}</td><td>{r.name}</td>{used.map((c) => { const v = r.values[c.key]; const t = v ? formatCell(v, ruleOf(c)) : ''; return <td key={c.key} className={v?.k === 'invalid' ? 'bad' : ''}>{t.length > 40 ? `${t.slice(0, 40)}…（${t.length}文字）` : t}</td> })}</tr>)}</tbody></table>
      {result.cases.length > PREVIEW && <p className="muted">ほか{n(result.cases.length - PREVIEW)}件</p>}
    </section>
  )
}

const NONE = '（未設定）'
const showLevel = (l: Level, c: ColumnDef): string => formatCell(l.value, ruleOf(c)) || NONE
/** 1行に1つの値。候補の説明（上限+1 など）は、値が残っている限り引き継ぐ */
function Levels({ column, method, levels, onChange }: { column: ColumnDef; method: GenerationMethod; levels: Level[]; onChange: (levels: Level[]) => void }): ReactNode {
  const [range, setRange] = useState<Range>({})
  const textOf = (list: readonly Level[], invalid: boolean): string => list.filter((l) => !!l.invalid === invalid).map((l) => showLevel(l, column)).join('\n')
  const [text, setText] = useState({ valid: textOf(levels, false), invalid: textOf(levels, true) })
  const edit = (next: typeof text): void => {
    setText(next)
    const labels = new Map(levels.map((l) => [showLevel(l, column), l.label]))
    const parse = (t: string, invalid: boolean): Level[] => [...new Set(t.split('\n').map((x) => x.replace(/\r$/, '')).filter((x) => x !== ''))].map((x) => ({ value: x === NONE ? UNSET : parseCell(x, ruleOf(column)), ...(labels.get(x) && { label: labels.get(x) }), ...(invalid && { invalid }) }))
    onChange([...parse(next.valid, false), ...parse(next.invalid, true)])
  }
  const suggest = (): void => { const next = candidates(method, column, range); setText({ valid: textOf(next, false), invalid: textOf(next, true) }); onChange(next) }
  const ranged = column.type === 'number' || column.type === 'date' || column.type === 'text'
  const type = column.type === 'date' ? 'date' : 'number'
  const names = column.type === 'text' ? ['最小の桁数', '最大の桁数'] : ['下限', '上限']
  const bad = levels.some((l) => l.value.k === 'invalid')
  const field = (key: keyof Range, label: string): ReactNode => <label>{label} <input type={type} step="any" aria-label={`${column.title}の${label}`} value={range[key] ?? ''} onChange={(e) => setRange({ ...range, [key]: e.target.value || undefined })} /></label>
  const area = (key: keyof typeof text, label: string): ReactNode => <textarea aria-label={`${column.title}の${label}`} rows={Math.min(8, Math.max(2, text[key].split('\n').length))} value={text[key]} onChange={(e) => edit({ ...text, [key]: e.target.value })} />
  return <tr>
    <td>{column.title}{column.required && <em>*</em>}</td>
    <td>{ranged ? <div className="range">{field('min', names[0]!)}{field('max', names[1]!)}{column.type === 'number' && field('step', '刻み')}</div> : null}
      <details className="options"><summary>NULL・空文字{column.type === 'text' && '・文字種'}</summary><div>
        <label>NULL{column.type === 'text' && 'と空文字'} <select aria-label={`${column.title}のNULLの扱い`} value={range.blanks ?? ''} onChange={(e) => setRange({ ...range, blanks: (e.target.value || undefined) as Range['blanks'] })}><option value="">候補に入れない</option><option value="valid">受け付ける</option><option value="invalid">受け付けない</option></select></label>
        {column.type === 'text' && <fieldset><legend>受け付ける文字種（選ぶと、ほかの文字種を受け付けない値にします）</legend>{Object.entries(CHAR_KINDS).map(([k, [label]]) => <label key={k} className="check"><input type="checkbox" checked={range.kinds?.includes(k as CharKind) ?? false} onChange={(e) => { const kinds = [...(range.kinds ?? []).filter((x) => x !== k), ...(e.target.checked ? [k as CharKind] : [])]; setRange({ ...range, kinds: kinds.length > 0 ? kinds : undefined }) }} />{label}</label>)}</fieldset>}
      </div></details>
      <button disabled={ranged && !range.min && !range.max && !range.blanks && !range.kinds} onClick={suggest}>候補を出す</button></td>
    <td>{area('valid', '受け付ける値')}{bad && <small className="bad">列の型に合わない値があります。わざと入れるときは、先頭に ' を付けます</small>}</td><td>{area('invalid', '受け付けない値')}</td>
  </tr>
}

function ValueInput({ column, value, label, placeholder, onChange }: { column: ColumnDef; value: CellValue | undefined; label: string; placeholder?: string; onChange: (v: CellValue) => void }): ReactNode {
  const shown = value ? formatCell(value, ruleOf(column)) : ''
  return <input key={shown} aria-label={label} defaultValue={shown} placeholder={placeholder} aria-invalid={value?.k === 'invalid'} list={column.options ? `gen-${column.key}` : undefined} onBlur={(e) => { if (e.target.value !== shown) onChange(parseCell(e.target.value, ruleOf(column))) }} />
}

function Base({ columns, base, onChange }: { columns: ColumnDef[]; base: Values; onChange: (base: Values) => void }): ReactNode {
  return columns.length > 0 && <>
    <h3>代表値</h3>
    <p className="muted">変えない列の値です。表で選んでいたケースの値を入れてあります。</p>
    <div className="base">{columns.map((c) => <label key={c.key}><span>{c.title}{c.required && <em>*</em>}</span><ValueInput column={c} label={`代表値の${c.title}`} value={base[c.key]} placeholder="未設定" onChange={(v) => { const { [c.key]: _, ...rest } = base; onChange(v.k === 'unset' ? rest : { ...rest, [c.key]: v }) }} />
      {c.options && <datalist id={`gen-${c.key}`}>{c.options.map((o) => <option key={o} value={o} />)}</datalist>}</label>)}</div>
  </>
}

/** 変える列の値を条件とする表。条件を選ばない列は、どの値でもよい */
function Rules<R extends { when: When[] }>({ label, factors, rows, heads, column, add, onChange, fields }: { label: string; factors: Factor[]; rows: R[]; heads: string[]; column: (key: string) => ColumnDef; add: () => void; onChange: (rows: R[]) => void; fields: (row: R, update: (row: R) => void, no: number) => ReactNode }): ReactNode {
  return <>
    {rows.length > 0 && <table className="list"><thead><tr><th><span className="sr-only">行</span></th>{factors.map((f) => <th key={f.column}>{column(f.column).title}</th>)}{heads.map((h) => <th key={h}>{h}</th>)}<th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>{rows.map((r, i) => { const update = (next: R): void => onChange(rows.map((x, k) => (k === i ? next : x))); return <tr key={i}><td className="num">{i + 1}</td>
        {factors.map((f) => <td key={f.column}><Pick label={`${label}${i + 1}の${column(f.column).title}`} levels={f.levels} column={column(f.column)} value={r.when.find((w) => w.column === f.column)?.values ?? []} onChange={(values) => { const rest = r.when.filter((w) => w.column !== f.column); update({ ...r, when: values.length > 0 ? [...rest, { column: f.column, values }] : rest }) }} /></td>)}
        {fields(r, update, i + 1)}<td><button aria-label={`${label}${i + 1}を削除`} onClick={() => onChange(rows.filter((_, k) => k !== i))}>削除</button></td></tr> })}</tbody></table>}
    <button onClick={add}>＋ {label}</button>
  </>
}
function Pick({ label, levels, column, value, onChange }: { label: string; levels: Level[]; column: ColumnDef; value: CellValue[]; onChange: (v: CellValue[]) => void }): ReactNode {
  const show = (v: CellValue): string => { const t = formatCell(v, ruleOf(column)) || NONE; return t.length > 20 ? `${t.slice(0, 20)}…（${t.length}文字）` : t }
  const same = (a: CellValue, b: CellValue): boolean => a.k === b.k && formatCell(a) === formatCell(b)
  const all = [...levels, ...value.filter((v) => !levels.some((l) => same(l.value, v))).map((v): Level => ({ value: v }))]
  return <details className="options"><summary aria-label={label}>{value.length === 0 ? 'どれでも' : value.map(show).join('、')}</summary><div>{all.map((l, i) => <label key={i} className="check"><input type="checkbox" checked={value.some((v) => same(v, l.value))} onChange={(e) => onChange(e.target.checked ? [...value, l.value] : value.filter((v) => !same(v, l.value)))} />{show(l.value)}{l.label && <small className="muted">（{l.label}）</small>}</label>)}</div></details>
}

function StateFields({ form, set, columns }: { form: Form; set: (patch: Partial<Form>) => void; columns: ColumnDef[] }): ReactNode {
  const pick = (key: keyof Form['columns'], label: string, list: ColumnDef[]): ReactNode => <label>{label} <select aria-label={label} value={form.columns[key]} onChange={(e) => set({ columns: { ...form.columns, [key]: e.target.value } })}><option value="">（選んでください）</option>{list.map((c) => <option key={c.key} value={c.key}>{c.title}</option>)}</select></label>
  const inputs = columns.filter((c) => c.role !== 'expected')
  return <>
    <h3>遷移</h3>
    <p className="muted">1行に1つ、「前の状態」「操作」「後の状態」を、タブかカンマで区切って書きます。Excelの3列をそのまま貼り付けられます。</p>
    <textarea aria-label="遷移" rows={6} className="grow" value={form.transitions} placeholder={'未承認\t承認\t承認済'} onChange={(e) => set({ transitions: e.target.value })} />
    <div className="line wrap">{pick('from', '前の状態を入れる列', inputs)}{pick('event', '操作を入れる列', inputs)}{form.length === 2 && pick('next', '2回目の操作を入れる列', inputs)}{pick('to', '後の状態を確かめる列', columns)}</div>
    <div className="line wrap">
      <label>続けて試す回数 <select value={form.length} onChange={(e) => set({ length: Number(e.target.value) as 1 | 2 })}><option value={1}>1回（全ての遷移）</option><option value={2}>2回（全ての続け方）</option></select></label>
      <label className="check"><input type="checkbox" checked={form.undefined} onChange={(e) => set({ undefined: e.target.checked })} />定義のない状態と操作の組も、期待値を未確定としてケースにする</label>
    </div>
  </>
}
