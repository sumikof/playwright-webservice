import { ancestorsOf, type ColumnDef, type Deadline, type Definition, type Edge, edgesOf, normalizeSteps, type StepDef, type WaitCheck, type WaitRule } from '@pws/shared'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import { api } from '../api'
import { useLoad } from '../useLoad'
import type { Spec, SpecSummary } from './api'
import { BindingField, type Source } from './BindingField'
import { CheckFields, newCheck } from './CheckFields'
import { type Catalog, columnType, type Contracts, inputsOf, outputsOf, tableSources } from './contracts'
import { branches } from './FlowChart'
import { uniqueKey } from './OperationPicker'

type Of<K extends StepDef['kind']> = StepDef & { kind: K }

/** 共通手順の一覧と、この手順が使うものの定義 */
export interface Procedures { list: SpecSummary[]; specs: ReadonlyMap<string, Spec> }
export function useProcedures(projectId: string, steps: readonly StepDef[]): { data: Procedures | undefined; error: unknown } {
  const ids = useMemo(() => [...new Set(steps.flatMap((s) => (s.kind === 'procedure' && s.procedureId ? [s.procedureId] : [])))].sort().join(','), [steps])
  return useLoad(useCallback(async (signal: AbortSignal) => {
    const [list, specs] = await Promise.all([
      api<{ items: SpecSummary[] }>('GET', `/projects/${projectId}/specs?kind=procedure`, { signal }),
      Promise.all((ids === '' ? [] : ids.split(',')).map(async (id) => [id, await api<Spec>('GET', `/projects/${projectId}/specs/${id}`, { signal })] as const)),
    ])
    return { list: list.items, specs: new Map(specs) }
  }, [projectId, ids]))
}
/** 共通手順が呼び出し元へ渡す値 */
export const procedureOutputs = (spec: Spec | undefined): string[] => spec?.steps.flatMap((s) => (s.kind === 'set_variable' ? s.set.map((v) => v.name) : [])) ?? []

// ---- 順序と営業日 ----

/** 省略した依存を書き出す。並べ替えや削除で、つながりが変わらないようにする */
const explicit = (steps: readonly StepDef[]): StepDef[] => { const edges = edgesOf(steps); return steps.map((s) => ({ ...s, after: edges.get(s.key)! })) }

/** 取り除いた工程を待っていた工程は、その前の工程を待つ */
export function removeStep(steps: readonly StepDef[], key: string): StepDef[] {
  const gone = edgesOf(steps).get(key)!
  return normalizeSteps(explicit(steps).filter((s) => s.key !== key).map((s) => {
    const after = s.after!.flatMap((e) => (e.key === key ? gone : [e]))
    return { ...s, after: after.filter((e, i) => after.findIndex((x) => x.key === e.key && x.branch === e.branch) === i) }
  }))
}

/** 並べ替える。一列の手順は動く順も変わり、分岐や並行のある手順は、つながりを保って表示の順だけを変える */
export function moveStep(steps: readonly StepDef[], from: number, to: number): StepDef[] {
  const linear = !branches(steps)
  const next = linear ? steps.map(({ after: _, ...s }) => s as StepDef) : explicit(steps)
  next.splice(to, 0, ...next.splice(from, 1))
  return normalizeSteps(next)
}

/** 枝の名前を変えたら、その枝に続く工程も合わせる */
export function renameBranch(steps: readonly StepDef[], key: string, from: string, to: string): StepDef[] {
  return steps.map((s): StepDef => s.key === key && s.kind === 'branch'
    ? { ...s, cases: s.cases.map((c) => (c.branch === from ? { ...c, branch: to } : c)), otherwise: s.otherwise === from ? to : s.otherwise }
    : s.after ? { ...s, after: s.after.map((e) => (e.key === key && e.branch === from ? { ...e, branch: to } : e)) } : s)
}

/** 分岐に続くのに、どの枝かが決まっていない工程 */
export const lacksBranch = (steps: readonly StepDef[], key: string): boolean => edgesOf(steps).get(key)!.some((e) => {
  const from = steps.find((s) => s.key === e.key)
  return from?.kind === 'branch' && ![...from.cases.map((c) => c.branch), from.otherwise].includes(e.branch ?? '')
})

export function Order({ steps, index, days, onChange }: { steps: readonly StepDef[]; index: number; days: boolean; onChange: (s: StepDef) => void }): ReactNode {
  const step = steps[index]!
  const previous = steps[index - 1]
  const mode = step.after === undefined ? 'previous' : step.after.length === 0 ? 'first' : 'chosen'
  const { ancestors } = ancestorsOf(steps)
  // 自分より後に動く工程を選ぶと、循環する
  const options = steps.filter((s) => s.key !== step.key && !ancestors.get(s.key)?.has(step.key)).flatMap((s): (Edge & { label: string })[] =>
    s.kind === 'branch' ? [...s.cases.map((c) => c.branch), s.otherwise].map((branch) => ({ key: s.key, branch, label: `${s.name} › ${branch}` })) : [{ key: s.key, label: s.name }])
  // 分岐の直後は、どちらの枝かを必ず決める
  const implied = edgesOf(steps).get(step.key)!.map((e): Edge => { const from = steps.find((s) => s.key === e.key); return from?.kind === 'branch' && !e.branch ? { ...e, branch: from.cases[0]!.branch } : e })
  const has = (e: Edge): boolean => !!step.after?.some((x) => x.key === e.key && (x.branch ?? '') === (e.branch ?? ''))
  const set = (after: Edge[] | undefined): void => {
    const { after: _, ...rest } = step
    onChange({ ...rest, ...(after && { after }) } as StepDef)
  }
  return (
    <div className="line wrap">
      {days && <label>営業日 <select aria-label="営業日" value={step.day ?? 0} onChange={(e) => onChange({ ...step, day: Number(e.target.value) || undefined })}>{Array.from({ length: Math.max(31, (step.day ?? 0) + 2) }, (_, d) => <option key={d} value={d}>{d === 0 ? 'D0（開始日）' : `D${d}（${d}営業日後）`}</option>)}</select></label>}
      <label>始める条件 <select aria-label="始める条件" value={mode} onChange={(e) => set(e.target.value === 'previous' ? undefined : e.target.value === 'first' ? [] : implied.length > 0 ? implied : options.slice(0, 1).map(({ label: _, ...o }) => o))}>
        <option value="previous">{previous ? `直前の「${previous.name}」の後` : '最初から'}</option>
        {index > 0 && <option value="first">最初から（ほかと並行）</option>}
        {options.length > 0 && <option value="chosen">工程を選ぶ…</option>}
      </select></label>
      {lacksBranch(steps, step.key) && <span className="bad">分岐の後は、「工程を選ぶ」でどの枝に続くかを指定してください</span>}
      {mode === 'chosen' && (
        <fieldset className="plain picks" aria-label="先に終わる工程">
          {options.map(({ label, ...e }) => <label key={`${e.key}/${e.branch}`} className="check"><input type="checkbox" checked={has(e)} onChange={() => set(has(e) ? step.after!.filter((x) => !(x.key === e.key && (x.branch ?? '') === (e.branch ?? ''))) : [...step.after!.filter((x) => x.key !== e.key), e])} />{label}</label>)}
          {step.after!.length > 1 && <small className="muted">選んだ工程がすべて終わってから始めます。分岐で対象外になった枝は待ちません</small>}
        </fieldset>
      )}
    </div>
  )
}

function DayField({ label, value, onChange }: { label: string; value: number; onChange: (d: number) => void }): ReactNode {
  return <label>D+<input type="number" className="short" min={0} max={250} aria-label={label} value={value} onChange={(e) => onChange(Math.min(250, Math.max(0, Math.trunc(e.target.valueAsNumber || 0))))} /></label>
}

/** 期限。過ぎても待ち続け、ホームと進行状況で知らせる */
export function DeadlineField({ value, day, onChange }: { value: Deadline | undefined; day: number; onChange: (d: Deadline | undefined) => void }): ReactNode {
  return (
    <div className="line">
      <label className="check"><input type="checkbox" checked={value !== undefined} onChange={(e) => onChange(e.target.checked ? { day, time: '18:00' } : undefined)} />期限を決める</label>
      {value && <><DayField label="期限の営業日" value={value.day} onChange={(d) => onChange({ ...value, day: d })} /><input type="time" aria-label="期限の時刻" value={value.time} onChange={(e) => e.target.value && onChange({ ...value, time: e.target.value })} /><small className="muted">過ぎても待ち続け、「ホーム」で知らせます</small></>}
    </div>
  )
}

// ---- 種類ごとの内容 ----

function BranchName({ label, value, others, onRename }: { label: string; value: string; others: readonly string[]; onRename: (to: string) => void }): ReactNode {
  const [text, setText] = useState(value)
  const name = text.trim()
  const problem = name === '' ? '枝の名前を入力してください' : others.includes(name) ? '同じ名前の枝があります' : undefined
  return <>
    <input aria-label={label} aria-invalid={problem !== undefined} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => { if (!problem && name !== value) onRename(name) }} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur() } }} />
    {problem && <small className="bad">{problem}。「{value}」のままです</small>}
  </>
}

export function BranchEditor({ projectId, step, sources, onChange, onRename }: { onRename: (from: string, to: string) => void; projectId: string; step: Of<'branch'>; sources: readonly Source[]; onChange: (s: StepDef) => void }): ReactNode {
  const names = new Set([...step.cases.map((c) => c.branch), step.otherwise])
  const name = (label: string, value: string): ReactNode => <BranchName key={value} {...{ label, value }} others={[...names].filter((n) => n !== value)} onRename={(to) => onRename(value, to)} />
  const patch = (k: number, p: Partial<Of<'branch'>['cases'][number]>): void => onChange({ ...step, cases: step.cases.map((c, i) => (i === k ? { ...c, ...p } : c)) })
  return <>
    <h3>分岐</h3>
    <p className="muted">上から順に調べ、最初に成り立った枝へ進みます。続く工程の「始める条件」で、枝を選んでください。</p>
    <table className="list">
      <thead><tr><th>枝の名前</th><th>値</th><th>条件</th><th>比べる値</th><th>比べ方</th><th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>
        {step.cases.map((c, k) => (
          <tr key={k}>
            <td>{name(`枝${k + 1}の名前`, c.branch)}</td>
            <CheckFields {...{ projectId, sources }} label={`枝${k + 1}の`} rule={c.when} onChange={(when) => patch(k, { when })} />
            <td className="actions"><button type="button" aria-label={`枝${k + 1}を削除`} disabled={step.cases.length === 1} onClick={() => onChange({ ...step, cases: step.cases.filter((_, i) => i !== k) })}>削除</button></td>
          </tr>
        ))}
        <tr><td>{name('どれにも当てはまらない枝の名前', step.otherwise)}</td><td colSpan={5} className="muted">どれにも当てはまらないとき</td></tr>
      </tbody>
    </table>
    <button type="button" onClick={() => { let n = step.cases.length + 1; while (names.has(`枝${n}`)) n++; onChange({ ...step, cases: [...step.cases, { branch: `枝${n}`, when: newCheck(sources) }] }) }}>＋ 枝</button>
  </>
}

const KINDS: Record<WaitCheck['kind'], string> = { business_date: '環境の業務日付', batch: 'バッチの正常終了', query: 'DB照会の結果', signal: '外部からの通知', datetime: '日時', manual: '人の確認' }
type Shared = { projectId: string; catalog: Catalog; contracts: Contracts | undefined; sources: readonly Source[]; stepKey: string; day: number }

export function WaitEditor({ rule, onChange, nested = false, name = '条件', ...shared }: Shared & { rule: WaitRule; onChange: (r: WaitRule) => void; nested?: boolean; name?: string }): ReactNode {
  const mode = 'any' in rule ? 'any' : 'all'
  const items = 'all' in rule ? rule.all : 'any' in rule ? rule.any : [rule]
  const set = (list: WaitRule[], m = mode): void => onChange(m === 'all' ? { all: list } : { any: list })
  const create = (kind: WaitCheck['kind']): WaitCheck => {
    if (kind === 'datetime') return { kind, day: shared.day, time: '09:00' }
    if (kind === 'business_date') return { kind, day: shared.day }
    if (kind === 'batch') return { kind, key: '', day: shared.day }
    if (kind === 'signal') return { kind, key: { from: 'const', value: { k: 'text', v: '' } } }
    if (kind === 'manual') return { kind, label: '' }
    return { kind, operationId: shared.catalog.operations.find((o) => o.kind === 'query')?.id ?? '', inputs: {}, until: { op: 'gte', actual: { from: 'ref', path: `steps.${shared.stepKey}.rowCount` }, expected: { from: 'const', value: { k: 'number', v: '1' } } } }
  }
  return (
    <div className={nested ? 'group nested' : 'group'} role="group" aria-label={`${name}のまとまり`}>
      <div className="line">次の<select aria-label={`${name}の組み合わせ`} value={mode} onChange={(e) => set(items, e.target.value as 'all' | 'any')}><option value="all">すべて</option><option value="any">どれか1つ</option></select>が成り立つまで待つ</div>
      {items.map((c, k) => {
        const change = (next: WaitRule): void => set(items.map((x, i) => (i === k ? next : x)))
        const label = nested ? `${name}-${k + 1}` : `${name}${k + 1}`
        return (
          <div key={k} className="cond">
            {'kind' in c
              ? <><select aria-label={`${label}の種類`} value={c.kind} onChange={(e) => change(create(e.target.value as WaitCheck['kind']))}>{Object.entries(KINDS).map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select><Cond {...shared} {...{ label }} value={c} onChange={change} /></>
              : <WaitEditor {...shared} nested rule={c} name={label} onChange={change} />}
            <button type="button" aria-label={`${label}を削除`} onClick={() => set(items.filter((_, i) => i !== k))}>削除</button>
          </div>
        )
      })}
      <div className="line"><button type="button" onClick={() => set([...items, create('business_date')])}>＋ 条件</button>{!nested && <button type="button" onClick={() => set([...items, { any: [create('business_date')] }])}>＋ 条件のまとまり</button>}</div>
    </div>
  )
}

function Cond({ projectId, catalog, contracts, sources, stepKey, label, value: c, onChange }: Shared & { label: string; value: WaitCheck; onChange: (c: WaitCheck) => void }): ReactNode {
  const days = (text: string): ReactNode => 'day' in c && <><DayField label={`${label}の営業日`} value={c.day} onChange={(day) => onChange({ ...c, day })} />{text}</>
  switch (c.kind) {
    case 'business_date': return <span className="line">が {days('の業務日付になる')}</span>
    case 'datetime': return <span className="line">{days('の実施日、')}<input type="time" aria-label={`${label}の時刻`} value={c.time} onChange={(e) => e.target.value && onChange({ ...c, time: e.target.value })} />を過ぎる</span>
    case 'batch': return <span className="line"><input aria-label={`${label}のバッチ`} placeholder="バッチの名前" title="「環境・設定」で登録した名前" value={c.key} onChange={(e) => onChange({ ...c, key: e.target.value })} />{days('の業務日付の分が終わる')}</span>
    case 'manual': return <input aria-label={`${label}の確認内容`} className="grow" placeholder="確かめる内容" value={c.label} onChange={(e) => onChange({ ...c, label: e.target.value })} />
    case 'signal': return <span className="line">通知のキー<BindingField {...{ projectId, sources }} label={`${label}の通知のキー`} value={c.key} onChange={(key) => key && onChange({ ...c, key })} /></span>
    case 'query': {
      const op = catalog.operations.find((o) => o.id === c.operationId)
      const contract = contracts?.get(c.operationId) ?? []
      const own: Source[] = outputsOf('query', contract).map((f) => ({ group: '照会の結果', path: `steps.${stepKey}.${f.path}`, label: f.label, type: columnType(f).type })).concat(tableSources('query', contract, `steps.${stepKey}`, '照会の結果'))
      return (
        <div className="grow">
          <select aria-label={`${label}の照会`} value={c.operationId} onChange={(e) => onChange({ ...c, operationId: e.target.value, inputs: {} })}>
            {!op && <option value={c.operationId}>（選んでください）</option>}
            {catalog.operations.filter((o) => o.kind === 'query' && (o.enabled || o === op)).map((o) => <option key={o.id} value={o.id}>{o.summary || o.externalId}</option>)}
          </select>
          {inputsOf(contract).map((f) => <div key={f.path} className="line"><span>{f.label}{f.required && <em>*</em>}</span><BindingField {...{ projectId, sources }} label={`${label}の${f.label}`} optional type={columnType(f).type} value={c.inputs[f.path]} onChange={(b) => { const { [f.path]: _, ...rest } = c.inputs; onChange({ ...c, inputs: b ? { ...rest, [f.path]: b } : rest }) }} /></div>)}
          <table><tbody><tr><CheckFields projectId={projectId} sources={[...own, ...sources]} label={`${label}の`} rule={c.until} onChange={(until) => onChange({ ...c, until })} /></tr></tbody></table>
        </div>
      )
    }
  }
}

export function ManualEditor({ step, onChange }: { step: Of<'manual'>; onChange: (s: StepDef) => void }): ReactNode {
  return <>
    <h3>確かめる内容</h3>
    <textarea aria-label="確かめる内容" rows={3} value={step.instruction} placeholder="例: 帳票の合計と明細の件数が、受注画面と一致すること" onChange={(e) => onChange({ ...step, instruction: e.target.value })} />
    <label className="check"><input type="checkbox" checked={step.requireComment} onChange={(e) => onChange({ ...step, requireComment: e.target.checked })} />合格でも、確認した内容の記入を求める</label>
  </>
}

export function ProcedureEditor({ projectId, step, procedures, sources, self, onChange }: { projectId: string; step: Of<'procedure'>; procedures: Procedures; sources: readonly Source[]; self?: string | undefined; onChange: (s: StepDef) => void }): ReactNode {
  const spec = procedures.specs.get(step.procedureId)
  const outputs = procedureOutputs(spec)
  return <>
    <h3>共通手順</h3>
    <div className="line">
      <select aria-label="使う共通手順" value={step.procedureId} onChange={(e) => onChange({ ...step, procedureId: e.target.value, name: procedures.list.find((p) => p.id === e.target.value)?.name ?? step.name, inputs: {} })}>
        {!procedures.list.some((p) => p.id === step.procedureId) && <option value={step.procedureId}>（選んでください）</option>}
        {procedures.list.filter((p) => p.id !== self).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      {spec && <a href={`#asset/${spec.id}`}>共通手順を開く</a>}
    </div>
    {spec && spec.columns.length > 0 && (
      <table className="list"><tbody>{spec.columns.map((c: ColumnDef) => (
        <tr key={c.key}><th scope="row">{c.title || c.key}{c.required && <em>*</em>}</th><td><BindingField {...{ projectId, sources }} label={c.title || c.key} type={c.type} optional value={step.inputs[c.key]} onChange={(b) => { const { [c.key]: _, ...rest } = step.inputs; onChange({ ...step, inputs: b ? { ...rest, [c.key]: b } : rest }) }} /></td></tr>
      ))}</tbody></table>
    )}
    {spec && <p className="muted">{spec.steps.length}工程。{outputs.length > 0 ? `後の工程で使える値: ${outputs.join('、')}` : '後の工程へ渡す値はありません。共通手順に「値の設定」を追加すると渡せます'}</p>}
  </>
}

/** 新しい工程。参照名が重ならないようにし、営業日は最後の工程に合わせる */
export function newStep(kind: Exclude<StepDef['kind'], 'operation'>, def: Definition, sources: readonly Source[], procedures: Procedures | undefined, self?: string): StepDef {
  const last = def.steps.at(-1)
  const key = (base: string): string => uniqueKey(base, new Set(def.steps.map((s) => s.key)))
  const base = { assertions: [], ...(last?.day && { day: last.day }) }
  switch (kind) {
    case 'verify': return { ...base, kind, key: key('check'), name: 'まとめて検証' }
    case 'set_variable': return { ...base, kind, key: key('set'), name: '値の設定', set: [{ name: uniqueKey('value1', new Set(def.steps.flatMap((s) => (s.kind === 'set_variable' ? s.set.map((v) => v.name) : [])))), value: { from: 'ref', path: 'run.id' } }] }
    case 'branch': return { ...base, kind, key: key('branch'), name: '分岐', cases: [{ branch: 'はい', when: newCheck(sources) }], otherwise: 'いいえ' }
    case 'wait': return { ...base, kind, key: key('wait'), name: '待機', condition: { all: [{ kind: 'business_date', day: last?.day ?? 0 }] } }
    case 'manual': return { ...base, kind, key: key('confirm'), name: '人の確認', instruction: '', requireComment: false }
    case 'procedure': {
      const first = procedures?.list.find((p) => p.id !== self)
      return { ...base, kind, key: key('proc'), name: first?.name ?? '共通手順', procedureId: first?.id ?? '', inputs: {} }
    }
  }
}
