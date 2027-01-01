import { ancestorsOf, type AssertionDef, type Definition, lastDay, RUN_BUILTINS, type StepDef, waitChecks } from '@pws/shared'
import { type ReactNode, useMemo, useState } from 'react'
import type { Issue } from '../api'
import { ErrorNote } from '../form'
import { BindingField, EMPTY, type Source } from './BindingField'
import { CheckFields, firstOutput, shortName } from './CheckFields'
import { type Catalog, type Contracts, columnType, inputsOf, outputsOf, tableSources, useCatalog, useContracts } from './contracts'
import { branches, FlowChart } from './FlowChart'
import { addOperation, OperationPicker, SIDE_EFFECT, uniqueKey } from './OperationPicker'
import { BranchEditor, DeadlineField, lacksBranch, ManualEditor, moveStep, newStep, Order, ProcedureEditor, procedureOutputs, type Procedures, removeStep, renameBranch, useProcedures, WaitEditor } from './StepKinds'

export type SpecKind = 'integration' | 'scenario' | 'procedure'
export const KIND_TEXT: Record<StepDef['kind'], string> = { operation: '操作', verify: '検証', set_variable: '値の設定', branch: '分岐', wait: '待機', manual: '人の確認', procedure: '共通手順' }

export function Steps({ projectId, specId, kind, def, onChange, canEdit, issues }: { projectId: string; specId: string; kind: SpecKind; def: Definition; onChange: (next: Definition) => void; canEdit: boolean; issues: readonly Issue[] }): ReactNode {
  const { data: catalog, error } = useCatalog(projectId)
  const contracts = useContracts(projectId, def.steps)
  const procedures = useProcedures(projectId, def.steps)
  const [picking, setPicking] = useState(false)
  const [open, setOpen] = useState<string | undefined>(def.steps[0]?.key)
  if (!catalog) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>

  const { steps } = def
  const setSteps = (next: StepDef[]): void => onChange({ ...def, steps: next })
  const move = (i: number, d: number): void => setSteps(moveStep(steps, i, i + d))
  const add = (type: Exclude<StepDef['kind'], 'operation'>): void => {
    const all = sourcesFor({ ...def, steps: [...steps, { key: '', name: '', kind: 'verify', assertions: [] }] }, catalog, contracts.data, procedures.data, steps.length, false, kind)
    const step = newStep(type, def, all, procedures.data, specId)
    setSteps([...steps, step])
    setOpen(step.key)
  }
  const describe = (s: StepDef): string => {
    const op = s.kind === 'operation' ? catalog.operations.find((o) => o.id === s.operationId) : undefined
    if (s.kind === 'operation') return op ? `${op.kind === 'query' ? 'DB照会' : '画面操作'}・${SIDE_EFFECT[op.sideEffect]}` : '操作が見つかりません'
    return KIND_TEXT[s.kind]
  }
  return (
    <div className="steps">
      <ErrorNote error={contracts.error ?? procedures.error} />
      {issues.filter((x) => x.path === 'steps').map((x) => <p key={x.message} className="bad">{x.message}</p>)}
      {branches(steps) && <FlowChart steps={steps} selected={open} onSelect={setOpen} />}
      <ol>
        {steps.map((s, i) => {
          const own = issues.filter((x) => x.path.startsWith(`steps.${i}.`))
          return (
            <li key={s.key} className={open === s.key ? 'on' : ''}>
              <header>
                <span className="num">{i + 1}</span>
                <button type="button" className="link" aria-expanded={open === s.key} onClick={() => setOpen(open === s.key ? undefined : s.key)}><b>{s.name}</b></button>
                <small className="muted">
                  {s.day ? `D${s.day}・` : ''}{describe(s)}{s.assertions.length > 0 && `・検証${s.assertions.length}件`}
                </small>
                {own.length > 0 && <span className="bad">{own.map((x) => `${condition(x.path)}${x.message}`).join('。')}</span>}
                {own.length === 0 && open !== s.key && lacksBranch(steps, s.key) && <span className="bad">どの枝に続くかを指定してください</span>}
                {canEdit && <span className="actions push">
                  <button type="button" aria-label={`${s.name}を上へ`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                  <button type="button" aria-label={`${s.name}を下へ`} disabled={i === steps.length - 1} onClick={() => move(i, 1)}>↓</button>
                  <button type="button" aria-label={`${s.name}を削除`} onClick={() => setSteps(removeStep(steps, s.key))}>削除</button>
                </span>}
              </header>
              {open === s.key && <fieldset className="plain" disabled={!canEdit}><Step {...{ projectId, specId, kind, def, catalog }} contracts={contracts.data} procedures={procedures.data} index={i} onChange={(next) => setSteps(steps.map((x) => (x === s ? next : x)))} onRename={(from, to) => setSteps(renameBranch(steps, s.key, from, to))} /></fieldset>}
            </li>
          )
        })}
      </ol>
      {steps.length === 0 && <p className="empty">{canEdit ? '「操作を追加」から、画面操作やDB照会を選んでください。必要な列と割当を自動で作ります' : '工程がまだありません'}</p>}
      {canEdit && <div className="line">
        <button type="button" className={steps.length === 0 ? 'primary' : ''} onClick={() => setPicking(true)}>＋ 操作を追加</button>
        <button type="button" onClick={() => add('verify')}>＋ 検証だけの工程</button>
        <button type="button" onClick={() => add('set_variable')}>＋ 値の設定</button>
        <button type="button" onClick={() => add('branch')}>＋ 分岐</button>
        {kind !== 'integration' && <><button type="button" onClick={() => add('wait')}>＋ 待機</button><button type="button" onClick={() => add('manual')}>＋ 人の確認</button></>}
        <button type="button" disabled={!procedures.data?.list.some((p) => p.id !== specId)} title="「共通資産」で作った共通手順を呼び出します" onClick={() => add('procedure')}>＋ 共通手順</button>
      </div>}
      {picking && (
        <OperationPicker projectId={projectId} catalog={catalog} onClose={() => setPicking(false)} onPick={(op, inputs, outputs) => {
          const next = addOperation(def, op, inputs, outputs, steps.length)
          const day = steps.at(-1)?.day
          onChange(day ? { ...next, steps: next.steps.map((x, i) => (i === steps.length ? { ...x, day } : x)) } : next)
          setOpen(next.steps.at(-1)!.key)
          setPicking(false)
        }} />
      )}
    </div>
  )
}

/** 待機の誤りが、どの条件のものか。画面の「条件2」と同じ番号で示す */
const condition = (path: string): string => { const n = [...path.matchAll(/\.(?:all|any)\.(\d+)/g)].map((m) => Number(m[1]) + 1); return n.length > 0 ? `条件${n.join('-')}: ` : '' }
const variablesIn = (steps: readonly StepDef[]): Set<string> => new Set(steps.flatMap((s) => (s.kind === 'set_variable' ? s.set.map((v) => v.name) : [])))

/** その工程で選べる値。必ず先に終わる工程の出力だけを出す。検証では、その工程自身の出力も選べる */
function sourcesFor(def: Definition, catalog: Catalog, contracts: Contracts | undefined, procedures: Procedures | undefined, index: number, own: boolean, kind: SpecKind): Source[] {
  const columns = (role: 'input' | 'expected' | 'attribute', group: string): Source[] => def.columns.filter((c) => c.role === role).map((c) => ({ group, path: `${role === 'expected' ? 'expected' : 'input'}.${c.key}`, label: c.title || c.key, type: c.type }))
  const self = def.steps[index]!.key
  const ancestors = ancestorsOf(def.steps).ancestors.get(self)
  const before = def.steps.filter((s) => ancestors?.has(s.key) || (own && s.key === self))
  const outputs = before.flatMap((s): Source[] => {
    const group = `${s.name}の結果`
    if (s.kind === 'procedure') return procedureOutputs(procedures?.specs.get(s.procedureId)).map((v) => ({ group, path: `steps.${s.key}.${v}`, label: `${s.name} › ${v}`, type: 'text' }))
    const query = s.kind === 'wait' ? waitChecks(s.condition).find((c) => c.kind === 'query')?.operationId : undefined
    const op = catalog.operations.find((o) => o.id === (s.kind === 'operation' ? s.operationId : query))
    const list = op ? contracts?.get(op.id) ?? [] : []
    return op ? [...outputsOf(op.kind, list).filter((f) => f.type !== 'array').map((f) => ({ group, path: `steps.${s.key}.${f.path}`, label: `${s.name} › ${f.label}`, type: columnType(f).type })), ...tableSources(op.kind, list, `steps.${s.key}`, group, `${s.name} › `)] : []
  }).reverse()
  const run = [...Object.entries(RUN_BUILTINS).map(([k, label]) => ({ group: '実行ごとの値', path: `run.${k}`, label, type: 'text' as const })), ...[...variablesIn(before)].map((v) => ({ group: '実行ごとの値', path: `run.${v}`, label: v, type: 'text' as const }))]
  const days = kind === 'integration' ? [] : Array.from({ length: Math.max(3, lastDay(def) ?? 0) + 1 }, (_, d): Source => ({ group: '業務日付', path: `day.${d}`, label: d === 0 ? 'D0（開始日）の業務日付' : `D${d} の業務日付`, type: 'date' }))
  return [...(own ? outputs : []), ...columns('input', '入力値の列'), ...columns('expected', '期待値の列'), ...columns('attribute', '属性の列'), ...(own ? [] : outputs), ...days, ...run]
}

function Step({ projectId, specId, kind, def, catalog, contracts, procedures, index, onChange, onRename }: { onRename: (from: string, to: string) => void; projectId: string; specId: string; kind: SpecKind; def: Definition; catalog: Catalog; contracts: Contracts | undefined; procedures: Procedures | undefined; index: number; onChange: (s: StepDef) => void }): ReactNode {
  const step = def.steps[index]!
  const before = useMemo(() => sourcesFor(def, catalog, contracts, procedures, index, false, kind), [def, catalog, contracts, procedures, index, kind])
  const after = useMemo(() => sourcesFor(def, catalog, contracts, procedures, index, true, kind), [def, catalog, contracts, procedures, index, kind])
  const contract = step.kind === 'operation' ? contracts?.get(step.operationId) : undefined
  const setAssertion = (k: number, a: AssertionDef | undefined): void => onChange({ ...step, assertions: step.assertions.flatMap((x, i) => (i === k ? (a ? [a] : []) : [x])) })
  const known = contract ? inputsOf(contract) : []
  return (
    <div className="step-body">
      <label className="line">工程の名前<input aria-label="工程の名前" value={step.name} onChange={(e) => onChange({ ...step, name: e.target.value })} /><code>steps.{step.key}</code></label>
      <Order steps={def.steps} index={index} days={kind !== 'integration'} onChange={onChange} />
      {step.kind === 'branch' && <BranchEditor {...{ projectId, step, onChange, onRename }} sources={before} />}
      {step.kind === 'wait' && <><h3>待つ条件</h3><WaitEditor {...{ projectId, catalog, contracts }} sources={before} stepKey={step.key} day={step.day ?? 0} rule={step.condition} onChange={(condition) => onChange({ ...step, condition })} /></>}
      {step.kind === 'manual' && <ManualEditor {...{ step, onChange }} />}
      {(step.kind === 'wait' || step.kind === 'manual') && <DeadlineField value={step.deadline} day={step.day ?? 0} onChange={(deadline) => onChange({ ...step, deadline })} />}
      {step.kind === 'procedure' && procedures && <ProcedureEditor {...{ projectId, step, procedures, onChange }} sources={before} self={specId} />}
      {step.kind === 'operation' && <>
        <h3>入力</h3>
        <table className="list">
          <tbody>
            {[...known, ...Object.keys(step.inputs).filter((p) => !known.some((f) => f.path === p)).map((path) => ({ path, label: path, type: '', required: false, secret: false, date: false }))].map((f) => (
              <tr key={f.path}>
                <th scope="row">{f.label}{f.required && <em>*</em>}{contract && !known.includes(f) && <small className="bad"> 契約にない項目です</small>}</th>
                <td><BindingField {...{ projectId }} label={f.label} sources={before} type={columnType(f).type} optional value={step.inputs[f.path]} onChange={(b) => {
                  const { [f.path]: _, ...rest } = step.inputs
                  onChange({ ...step, inputs: b ? { ...rest, [f.path]: b } : rest })
                }} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </>}
      {step.kind === 'set_variable' && <>
        <h3>設定する値</h3>
        {step.set.map((v, k) => (
          <div key={k} className="line">
            <input aria-label="変数の名前" value={v.name} onChange={(e) => onChange({ ...step, set: step.set.map((x, i) => (i === k ? { ...x, name: e.target.value } : x)) })} />＝
            <BindingField {...{ projectId }} label={`${v.name}の値`} sources={before} value={v.value} onChange={(b) => b && onChange({ ...step, set: step.set.map((x, i) => (i === k ? { ...x, value: b } : x)) })} />
            <button type="button" disabled={step.set.length === 1} onClick={() => onChange({ ...step, set: step.set.filter((_, i) => i !== k) })}>削除</button>
          </div>
        ))}
        <button type="button" onClick={() => onChange({ ...step, set: [...step.set, { name: uniqueKey(`value${step.set.length + 1}`, variablesIn(def.steps)), value: { from: 'ref', path: 'run.id' } }] })}>＋ 値</button>
      </>}
      {step.kind !== 'branch' && step.kind !== 'procedure' && step.kind !== 'manual' && <>
      <h3>検証</h3>
      {step.assertions.length > 0 && (
        <table className="list">
          <thead><tr><th>有効</th><th>名前</th><th>実測値</th><th>条件</th><th>期待値</th><th>比べ方</th><th /></tr></thead>
          <tbody>{step.assertions.map((a, k) => <Assertion key={k} {...{ projectId }} n={k + 1} value={a} sources={after} onChange={(next) => setAssertion(k, next)} />)}</tbody>
        </table>
      )}
      <button type="button" onClick={() => {
        const first = firstOutput(after)
        onChange({ ...step, assertions: [...step.assertions, { name: first ? shortName(first) : '確認', enabled: true, rule: { op: 'eq', actual: { from: 'ref', path: first?.path ?? 'run.id' }, expected: EMPTY } }] })
      }}>＋ 検証</button>
      </>}
    </div>
  )
}

function Assertion({ projectId, n, value, sources, onChange }: { projectId: string; n: number; value: AssertionDef; sources: readonly Source[]; onChange: (a: AssertionDef | undefined) => void }): ReactNode {
  const { rule } = value
  const p = `検証${n}の`
  const source = 'op' in rule ? sources.find((x) => rule.actual.from === 'ref' && x.path === rule.actual.path) : undefined
  return (
    <tr>
      <td><input type="checkbox" aria-label={`${p}有効`} checked={value.enabled} onChange={(e) => onChange({ ...value, enabled: e.target.checked })} /></td>
      <td><input aria-label={`${p}名前`} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} /></td>
      {/* 名前を変えていなければ、選んだ項目の名前に合わせる */}
      <CheckFields {...{ projectId, sources, rule }} label={p} onChange={(next, picked) => onChange({ ...value, rule: next, name: picked && (!source || value.name === shortName(source)) ? shortName(picked) : value.name })} />
      <td className="actions"><button type="button" aria-label={`${p}削除`} onClick={() => onChange(undefined)}>削除</button></td>
    </tr>
  )
}
