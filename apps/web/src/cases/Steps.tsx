import { type AssertionDef, type Check, type CompareOp, type CompareOptions, type Definition, RUN_BUILTINS, type RoundMode, type StepDef, UNARY_OPS } from '@pws/shared'
import { type ReactNode, useMemo, useState } from 'react'
import type { Issue } from '../api'
import { ErrorNote } from '../form'
import { BindingField, EMPTY, type Source } from './BindingField'
import { type Catalog, type Contracts, columnType, inputsOf, outputsOf, useCatalog, useContracts } from './contracts'
import { addOperation, OperationPicker, SIDE_EFFECT, uniqueKey } from './OperationPicker'

const OPS: Record<CompareOp, string> = {
  eq: '等しい', ne: '等しくない', lt: 'より小さい', lte: '以下', gt: 'より大きい', gte: '以上', between: '範囲内', contains: 'を含む', notContains: 'を含まない', startsWith: 'で始まる', matches: '正規表現に合う',
  isNull: 'NULLである', isNotNull: 'NULLでない', isEmpty: '空文字である', isNotEmpty: '空文字でない', isBlank: 'NULLか空文字', isNotBlank: '値がある',
}
const ROUND: Record<RoundMode, string> = { halfUp: '四捨五入', down: '切捨て', up: '切上げ', halfEven: '偶数丸め' }

export function Steps({ projectId, def, onChange, canEdit, issues }: { projectId: string; def: Definition; onChange: (next: Definition) => void; canEdit: boolean; issues: readonly Issue[] }): ReactNode {
  const { data: catalog, error } = useCatalog(projectId)
  const contracts = useContracts(projectId, def.steps)
  const [picking, setPicking] = useState(false)
  const [open, setOpen] = useState<string | undefined>(def.steps[0]?.key)
  if (!catalog) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>

  const { steps } = def
  const setSteps = (next: StepDef[]): void => onChange({ ...def, steps: next })
  const move = (i: number, d: number): void => {
    const next = [...steps]
    next.splice(i + d, 0, ...next.splice(i, 1))
    setSteps(next)
  }
  const add = (kind: 'verify' | 'set_variable'): void => {
    const base = { key: uniqueKey(kind === 'verify' ? 'check' : 'set', new Set(steps.map((s) => s.key))), assertions: [] }
    setSteps([...steps, kind === 'verify' ? { ...base, kind, name: 'まとめて確認' } : { ...base, kind, name: '値の設定', set: [{ name: uniqueKey('value1', variablesIn(steps)), value: { from: 'ref', path: 'run.id' } }] }])
    setOpen(base.key)
  }
  return (
    <fieldset className="plain steps" disabled={!canEdit}>
      <ErrorNote error={contracts.error} />
      <ol>
        {steps.map((s, i) => {
          const op = s.kind === 'operation' ? catalog.operations.find((o) => o.id === s.operationId) : undefined
          const own = issues.filter((x) => x.path.startsWith(`steps.${i}.`))
          return (
            <li key={s.key} className={open === s.key ? 'on' : ''}>
              <header>
                <span className="num">{i + 1}</span>
                <button type="button" className="link" aria-expanded={open === s.key} onClick={() => setOpen(open === s.key ? undefined : s.key)}><b>{s.name}</b></button>
                <small className="muted">
                  {op ? `${op.kind === 'query' ? 'DB照会' : '画面操作'}・${SIDE_EFFECT[op.sideEffect]}` : s.kind === 'verify' ? '検証だけ' : s.kind === 'set_variable' ? '値の設定' : '操作が見つかりません'}・検証{s.assertions.length}件
                </small>
                {own.length > 0 && <span className="bad">{own.map((x) => x.message).join('。')}</span>}
                <span className="actions push">
                  <button type="button" aria-label={`${s.name}を上へ`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                  <button type="button" aria-label={`${s.name}を下へ`} disabled={i === steps.length - 1} onClick={() => move(i, 1)}>↓</button>
                  <button type="button" aria-label={`${s.name}を削除`} onClick={() => setSteps(steps.filter((x) => x !== s))}>削除</button>
                </span>
              </header>
              {open === s.key && <Step {...{ projectId, def, catalog }} contracts={contracts.data} index={i} onChange={(next) => setSteps(steps.map((x) => (x === s ? next : x)))} />}
            </li>
          )
        })}
      </ol>
      {steps.length === 0 && <p className="empty">「操作を追加」から、画面操作やDB照会を選んでください。必要な列と割当を自動で作ります</p>}
      <div className="line">
        <button type="button" className={steps.length === 0 ? 'primary' : ''} onClick={() => setPicking(true)}>＋ 操作を追加</button>
        <button type="button" onClick={() => add('verify')}>＋ 検証だけの工程</button>
        <button type="button" onClick={() => add('set_variable')}>＋ 値の設定</button>
      </div>
      {picking && (
        <OperationPicker projectId={projectId} catalog={catalog} onClose={() => setPicking(false)} onPick={(op, inputs, outputs) => {
          const next = addOperation(def, op, inputs, outputs, steps.length)
          onChange(next)
          setOpen(next.steps.at(-1)!.key)
          setPicking(false)
        }} />
      )}
    </fieldset>
  )
}

const variablesIn = (steps: readonly StepDef[]): Set<string> => new Set(steps.flatMap((s) => (s.kind === 'set_variable' ? s.set.map((v) => v.name) : [])))

/** その工程で選べる値。検証では、その工程自身の出力も選べる */
function sourcesFor(def: Definition, catalog: Catalog, contracts: Contracts | undefined, index: number, own: boolean): Source[] {
  const columns = (role: 'input' | 'expected' | 'attribute', group: string): Source[] => def.columns.filter((c) => c.role === role).map((c) => ({ group, path: `${role === 'expected' ? 'expected' : 'input'}.${c.key}`, label: c.title || c.key, type: c.type }))
  const before = def.steps.slice(0, own ? index + 1 : index)
  const outputs = before.flatMap((s) => {
    const op = s.kind === 'operation' ? catalog.operations.find((o) => o.id === s.operationId) : undefined
    return op ? outputsOf(op.kind, contracts?.get(op.id) ?? []).map((f) => ({ group: `${s.name}の結果`, path: `steps.${s.key}.${f.path}`, label: `${s.name} › ${f.label}`, type: columnType(f).type })) : []
  }).reverse()
  const run = [...Object.entries(RUN_BUILTINS).map(([k, label]) => ({ group: '実行ごとの値', path: `run.${k}`, label, type: 'text' as const })), ...[...variablesIn(before)].map((v) => ({ group: '実行ごとの値', path: `run.${v}`, label: v, type: 'text' as const }))]
  return [...(own ? outputs : []), ...columns('input', '入力値の列'), ...columns('expected', '期待値の列'), ...columns('attribute', '属性の列'), ...(own ? [] : outputs), ...run]
}

function Step({ projectId, def, catalog, contracts, index, onChange }: { projectId: string; def: Definition; catalog: Catalog; contracts: Contracts | undefined; index: number; onChange: (s: StepDef) => void }): ReactNode {
  const step = def.steps[index]!
  const before = useMemo(() => sourcesFor(def, catalog, contracts, index, false), [def, catalog, contracts, index])
  const after = useMemo(() => sourcesFor(def, catalog, contracts, index, true), [def, catalog, contracts, index])
  const contract = step.kind === 'operation' ? contracts?.get(step.operationId) : undefined
  const setAssertion = (k: number, a: AssertionDef | undefined): void => onChange({ ...step, assertions: step.assertions.flatMap((x, i) => (i === k ? (a ? [a] : []) : [x])) })
  const known = contract ? inputsOf(contract) : []
  return (
    <div className="step-body">
      <label className="line">工程の名前<input aria-label="工程の名前" value={step.name} onChange={(e) => onChange({ ...step, name: e.target.value })} /><code>steps.{step.key}</code></label>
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
      <h3>検証</h3>
      {step.assertions.length > 0 && (
        <table className="list">
          <thead><tr><th>有効</th><th>名前</th><th>実測値</th><th>条件</th><th>期待値</th><th>比べ方</th><th /></tr></thead>
          <tbody>{step.assertions.map((a, k) => <Assertion key={k} {...{ projectId }} n={k + 1} value={a} sources={after} onChange={(next) => setAssertion(k, next)} />)}</tbody>
        </table>
      )}
      <button type="button" onClick={() => {
        const first = after.find((s) => s.path.startsWith('steps.'))
        onChange({ ...step, assertions: [...step.assertions, { name: first ? shortName(first) : '確認', enabled: true, rule: { op: 'eq', actual: { from: 'ref', path: first?.path ?? 'run.id' }, expected: EMPTY } }] })
      }}>＋ 検証</button>
    </div>
  )
}

const shortName = (s: Source): string => s.label.split(' › ').at(-1)!
const ORDERED: ReadonlySet<CompareOp> = new Set(['lt', 'lte', 'gt', 'gte', 'between'])

function Assertion({ projectId, n, value, sources, onChange }: { projectId: string; n: number; value: AssertionDef; sources: readonly Source[]; onChange: (a: AssertionDef | undefined) => void }): ReactNode {
  const { rule } = value
  const p = `検証${n}の`
  const head = <><td><input type="checkbox" aria-label={`${p}有効`} checked={value.enabled} onChange={(e) => onChange({ ...value, enabled: e.target.checked })} /></td><td><input aria-label={`${p}名前`} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} /></td></>
  const remove = <td className="actions"><button type="button" aria-label={`${p}削除`} onClick={() => onChange(undefined)}>削除</button></td>
  if (!('op' in rule)) return <tr>{head}<td colSpan={4} className="muted">複数の条件を組み合わせた検証です。画面での編集は Phase 3 で対応します</td>{remove}</tr>
  const set = (patch: Partial<Check>): void => onChange({ ...value, rule: { ...rule, ...patch } })
  const source = sources.find((x) => rule.actual.from === 'ref' && x.path === rule.actual.path)
  const typed = { type: source?.type === 'select' ? 'text' : source?.type ?? 'text', guess: ORDERED.has(rule.op) } as const
  const change = (op: CompareOp): void => {
    const { expected, to, ...rest } = rule
    onChange({ ...value, rule: { ...rest, op, ...(!UNARY_OPS.has(op) && { expected: expected ?? EMPTY }), ...(op === 'between' && { to: to ?? EMPTY }) } })
  }
  return (
    <tr>
      {head}
      <td><BindingField {...{ projectId, sources }} label={`${p}実測値`} value={rule.actual} onChange={(b) => {
        if (!b) return
        // 名前を変えていなければ、選んだ項目の名前に合わせる
        const next = sources.find((x) => b.from === 'ref' && x.path === b.path)
        onChange({ ...value, name: next && (!source || value.name === shortName(source)) ? shortName(next) : value.name, rule: { ...rule, actual: b } })
      }} /></td>
      <td><select aria-label={`${p}条件`} value={rule.op} onChange={(e) => change(e.target.value as CompareOp)}>{Object.entries(OPS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>
      <td>
        {!UNARY_OPS.has(rule.op) && <BindingField {...{ projectId, sources, ...typed }} label={`${p}期待値`} value={rule.expected} onChange={(b) => b && set({ expected: b })} />}
        {rule.op === 'between' && <>〜<BindingField {...{ projectId, sources, ...typed }} label={`${p}上限`} value={rule.to} onChange={(b) => b && set({ to: b })} /></>}
      </td>
      <td><Options label={p} value={rule.options ?? {}} onChange={(options) => set({ options })} /></td>
      {remove}
    </tr>
  )
}

const summary = (o: CompareOptions): string =>
  [o.as && `${{ text: '文字', number: '数値', boolean: 'true/false', date: '日付' }[o.as]}として`, o.trim && '空白を除く', o.nfkc && '全角半角をそろえる', o.emptyEqualsNull && '空文字=NULL', o.round && `${ROUND[o.round.mode]}${o.round.digits}桁`, o.tolerance && `許容差${o.tolerance}`].filter(Boolean).join('、') || '既定'

function Options({ label, value: o, onChange }: { label: string; value: CompareOptions; onChange: (o: CompareOptions) => void }): ReactNode {
  const flag = (key: 'trim' | 'nfkc' | 'emptyEqualsNull', text: string): ReactNode => (
    <label className="check"><input type="checkbox" checked={!!o[key]} onChange={(e) => onChange({ ...o, [key]: e.target.checked || undefined })} />{text}</label>
  )
  return (
    <details className="options">
      <summary aria-label={`${label}比べ方`}>{summary(o)}</summary>
      <div>
        <label>型 <select aria-label={`${label}型`} value={o.as ?? ''} onChange={(e) => onChange({ ...o, as: (e.target.value || undefined) as CompareOptions['as'] })}><option value="">期待値の型</option><option value="text">文字</option><option value="number">数値</option><option value="date">日付</option><option value="boolean">true/false</option></select></label>
        {flag('trim', '前後の空白を除く')}{flag('nfkc', '全角・半角の違いを無視')}{flag('emptyEqualsNull', '期待がNULLのとき空文字も一致')}
        <label>丸め <select aria-label={`${label}丸め`} value={o.round?.mode ?? ''} onChange={(e) => onChange({ ...o, round: e.target.value ? { digits: o.round?.digits ?? 0, mode: e.target.value as RoundMode } : undefined })}><option value="">しない</option>{Object.entries(ROUND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        {o.round && <label>小数 <input type="number" min={0} max={20} aria-label={`${label}小数桁`} value={o.round.digits} onChange={(e) => onChange({ ...o, round: { ...o.round!, digits: Math.min(20, Math.max(0, Math.trunc(e.target.valueAsNumber || 0))) } })} /> 桁</label>}
        <label>許容差 <input aria-label={`${label}許容差`} defaultValue={o.tolerance} onBlur={(e) => onChange({ ...o, tolerance: e.target.value.trim() || undefined })} /></label>
      </div>
    </details>
  )
}
