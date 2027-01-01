import { type Binding, type Check, type CompareOp, type CompareOptions, REGISTERED, type RoundMode, type RowColumn, type RowsRule, type Rule, UNARY_OPS } from '@pws/shared'
import { type ReactNode, useCallback } from 'react'
import { api } from '../api'
import { useLoad } from '../useLoad'
import { BindingField, EMPTY, type Source } from './BindingField'

const OPS: Record<CompareOp, string> = {
  eq: '等しい', ne: '等しくない', lt: 'より小さい', lte: '以下', gt: 'より大きい', gte: '以上', between: '範囲内', contains: 'を含む', notContains: 'を含まない', startsWith: 'で始まる', matches: '正規表現に合う',
  isNull: 'NULLである', isNotNull: 'NULLでない', isEmpty: '空文字である', isNotEmpty: '空文字でない', isBlank: 'NULLか空文字', isNotBlank: '値がある', in: '候補のどれか',
}
const ROUND: Record<RoundMode, string> = { halfUp: '四捨五入', down: '切捨て', up: '切上げ', halfEven: '偶数丸め' }

export const shortName = (s: Source): string => s.label.split(' › ').at(-1)!
export const newCheck = (sources: readonly Source[]): Check => ({ op: 'eq', actual: { from: 'ref', path: (firstOutput(sources) ?? sources[0])?.path ?? 'run.id' }, expected: EMPTY })
export const firstOutput = (sources: readonly Source[]): Source | undefined => sources.find((s) => s.path.startsWith('steps.') && !s.columns && !s.list)
const ORDERED: ReadonlySet<CompareOp> = new Set(['lt', 'lte', 'gt', 'gte', 'between'])

type Common = { projectId: string; label: string; sources: readonly Source[] }
type Kind = 'rows' | 'each' | 'set' | 'group' | 'registered'
const KINDS: Record<Kind, string> = { rows: '明細どうしを比べる', each: '明細の各行を調べる', set: '値の集まりを比べる', group: '条件を組み合わせる', registered: '登録済みの検証' }
const kindOf = (r: Rule): CompareOp | Kind => ('op' in r ? r.op : 'rows' in r ? 'rows' : 'each' in r ? 'each' : 'set' in r ? 'set' : 'registered' in r ? 'registered' : 'group')
const isKind = (k: string): k is Kind => Object.hasOwn(KINDS, k)

/** 調べ方を変える。今の条件は、組合せの1つ目として残す */
function convert(rule: Rule, kind: Kind, sources: readonly Source[]): Rule {
  const table: Binding = { from: 'ref', path: sources.find((s) => s.columns)?.path ?? 'steps.照会.rows' }
  const list: Binding = { from: 'ref', path: sources.find((s) => s.list)?.path ?? table.path }
  switch (kind) {
    case 'rows': return { rows: 'equal', actual: table, expected: { from: 'shared', path: 'shared.' }, columns: [] }
    case 'each': { const c = sources.find((s) => s.path === table.path)?.columns?.[0]; return { each: 'every', of: table, rule: { op: 'eq', actual: { from: 'ref', path: `row.${c?.path ?? '列'}` }, expected: EMPTY } } }
    case 'set': return { set: 'equal', actual: list, list: [EMPTY] }
    case 'registered': return { registered: Object.keys(REGISTERED)[0]!, args: {} }
    case 'group': return { all: [rule, newCheck(sources)] }
  }
}
function RuleSelect({ label, rule, sources, onChange }: Omit<Common, 'projectId'> & { rule: Rule; onChange: (r: Rule) => void }): ReactNode {
  const change = (next: string): void => {
    if (isKind(next)) return onChange(convert(rule, next, sources))
    const op = next as CompareOp
    const { expected, to, list, ...rest } = 'op' in rule ? rule : newCheck(sources)
    onChange({ ...rest, op, ...(op === 'in' ? { list: list ?? [expected ?? EMPTY] } : !UNARY_OPS.has(op) && { expected: expected ?? list?.[0] ?? EMPTY }), ...(op === 'between' && { to: to ?? EMPTY }) })
  }
  return (
    <select aria-label={`${label}条件`} value={kindOf(rule)} onChange={(e) => change(e.target.value)}>
      <optgroup label="1つの値を比べる">{Object.entries(OPS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</optgroup>
      <optgroup label="ほかの調べ方">{Object.entries(KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</optgroup>
    </select>
  )
}

/** 1つの比較を編集する4つのセル(実測値・条件・期待値・比べ方)。ほかの調べ方では、4列をまとめて使う */
export function CheckFields({ projectId, label: p, rule, sources, onChange }: Common & { rule: Rule; onChange: (rule: Rule, source?: Source) => void }): ReactNode {
  if (!('op' in rule)) return <td colSpan={4}><RuleEditor {...{ projectId, rule, sources, onChange }} label={p} /></td>
  const set = (patch: Partial<Check>): void => onChange({ ...rule, ...patch })
  const source = sources.find((x) => rule.actual.from === 'ref' && x.path === rule.actual.path)
  const typed = { type: source?.type === 'select' ? 'text' : source?.type ?? 'text', guess: ORDERED.has(rule.op) } as const
  return <>
    <td><BindingField {...{ projectId, sources }} label={`${p}実測値`} value={rule.actual} onChange={(b) => b && onChange({ ...rule, actual: b }, sources.find((x) => b.from === 'ref' && x.path === b.path))} /></td>
    <td><RuleSelect {...{ sources, rule, onChange }} label={p} /></td>
    <td>
      {rule.op === 'in' ? <ListFields {...{ projectId, sources, ...typed }} label={`${p}候補`} value={rule.list ?? []} onChange={(list) => set({ list })} />
        : !UNARY_OPS.has(rule.op) && <BindingField {...{ projectId, sources, ...typed }} label={`${p}期待値`} value={rule.expected} onChange={(b) => b && set({ expected: b })} />}
      {rule.op === 'between' && <>〜<BindingField {...{ projectId, sources, ...typed }} label={`${p}上限`} value={rule.to} onChange={(b) => b && set({ to: b })} /></>}
    </td>
    <td><Options label={p} value={rule.options ?? {}} onChange={(options) => set({ options })} /></td>
  </>
}

function ListFields({ projectId, label, value, sources, onChange, type = 'text' }: Common & { value: Binding[]; type?: Source['type']; onChange: (list: Binding[]) => void }): ReactNode {
  return <span className="list-fields">
    {value.map((b, i) => <span key={i} className="line">
      <BindingField {...{ projectId, sources, type }} want={['value', 'list']} label={`${label}${i + 1}`} value={b} onChange={(next) => next && onChange(value.map((x, k) => (k === i ? next : x)))} />
      <button type="button" aria-label={`${label}${i + 1}を削除`} disabled={value.length === 1} onClick={() => onChange(value.filter((_, k) => k !== i))}>×</button>
    </span>)}
    <button type="button" aria-label={`${label}を追加`} onClick={() => onChange([...value, EMPTY])}>＋ 値</button>
  </span>
}

const GROUP = { all: 'すべてを満たす', any: 'どれかを満たす', not: '満たさない' } as const
function RuleEditor({ projectId, label: p, rule, sources, onChange }: Common & { rule: Rule; onChange: (r: Rule) => void }): ReactNode {
  const common = { projectId, sources }
  const head = <RuleSelect {...{ sources, rule, onChange }} label={p} />
  const child = (r: Rule, label: string, set: (r: Rule) => void, from = sources): ReactNode => <table className="nested"><tbody><tr><CheckFields {...{ projectId, label, rule: r, sources: from }} onChange={(next) => set(next)} /></tr></tbody></table>
  if ('op' in rule) return child(rule, p, onChange)
  if ('all' in rule || 'any' in rule || 'not' in rule) {
    const mode = 'all' in rule ? 'all' : 'any' in rule ? 'any' : 'not'
    const items = 'all' in rule ? rule.all : 'any' in rule ? rule.any : [rule.not]
    const make = (m: keyof typeof GROUP, list: Rule[]): Rule => (m === 'all' ? { all: list } : m === 'any' ? { any: list } : { not: list.length === 1 ? list[0]! : { any: list } })
    return <div className="rule">
      <div className="line">{head}<select aria-label={`${p}組合せ方`} value={mode} onChange={(e) => onChange(make(e.target.value as keyof typeof GROUP, items))}>{Object.entries(GROUP).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
      {items.map((r, i) => <div key={i} className="line">
        <span className="num">{i + 1}</span>{child(r, `${p}${i + 1}番目の`, (next) => onChange(make(mode, items.map((x, k) => (k === i ? next : x)))))}
        {mode !== 'not' && <button type="button" aria-label={`${p}${i + 1}番目の条件を削除`} disabled={items.length === 1} onClick={() => onChange(make(mode, items.filter((_, k) => k !== i)))}>削除</button>}
      </div>)}
      {mode !== 'not' && <button type="button" onClick={() => onChange(make(mode, [...items, newCheck(sources)]))}>＋ 条件</button>}
    </div>
  }
  if ('set' in rule) return <div className="rule">
    <div className="line">{head}<BindingField {...common} want={['list', 'value']} calc={false} label={`${p}実測値`} value={rule.actual} onChange={(b) => b && onChange({ ...rule, actual: b })} />
      <select aria-label={`${p}集まりの比べ方`} value={rule.set} onChange={(e) => onChange({ ...rule, set: e.target.value as 'equal' })}><option value="equal">が、次の値と過不足なく一致する</option><option value="contains">が、次の値をすべて含む</option></select></div>
    <ListFields {...common} label={`${p}期待値`} value={rule.list} onChange={(list) => onChange({ ...rule, list })} />
    <small className="muted">並び順と重複は問いません。重複を確かめるときは「明細どうしを比べる」を使います</small>
  </div>
  if ('each' in rule) {
    const table = sources.find((s) => rule.of.from === 'ref' && s.path === rule.of.path)
    const row = (table?.columns ?? []).map((c): Source => ({ group: 'この行の値', path: `row.${c.path}`, label: c.label, type: c.type }))
    return <div className="rule">
      <div className="line">{head}<BindingField {...common} want={['table']} label={`${p}明細`} value={rule.of} onChange={(b) => b && onChange({ ...rule, of: b })} />の
        <select aria-label={`${p}行の範囲`} value={rule.each} onChange={(e) => onChange({ ...rule, each: e.target.value as 'every' })}><option value="every">すべての行が</option><option value="some">どれかの行が</option></select></div>
      {child(rule.rule, `${p}行の`, (next) => onChange({ ...rule, rule: next }), [...row, ...sources])}
      <small className="muted">明細が0件のときは、不合格になります</small>
    </div>
  }
  if ('registered' in rule) {
    const def = REGISTERED[rule.registered]
    return <div className="rule">
      <div className="line">{head}<select aria-label={`${p}登録済みの検証`} value={rule.registered} onChange={(e) => onChange({ registered: e.target.value, args: {} })}>{Object.entries(REGISTERED).map(([k, v]) => <option key={k} value={k}>{v.title}</option>)}{!def && <option value={rule.registered}>{rule.registered}</option>}</select></div>
      {def?.args.map((a) => <label key={a.name} className="line"><span>{a.title}</span>
        {a.options ? <select aria-label={`${p}${a.title}`} value={constText(rule.args[a.name])} onChange={(e) => onChange({ ...rule, args: { ...rule.args, [a.name]: { from: 'const', value: { k: 'text', v: e.target.value } } } })}><option value="" disabled>（選んでください）</option>{a.options.map((o) => <option key={o}>{o}</option>)}</select>
          : <BindingField {...common} type={a.type} label={`${p}${a.title}`} value={rule.args[a.name]} onChange={(b) => b && onChange({ ...rule, args: { ...rule.args, [a.name]: b } })} />}
      </label>)}
    </div>
  }
  return <RowsEditor {...{ projectId, rule, sources, onChange, head }} label={p} />
}
const constText = (b: Binding | undefined): string => (b?.from === 'const' && b.value.k === 'text' ? b.value.v : '')

interface SharedSet { code: string; name: string; columns: { key: string; title: string; type: Source['type'] }[] }
function RowsEditor({ projectId, label: p, rule, sources, onChange, head }: Common & { rule: RowsRule; onChange: (r: Rule) => void; head: ReactNode }): ReactNode {
  const { data } = useLoad(useCallback(async (signal: AbortSignal) => (await api<{ items: SharedSet[] }>('GET', `/projects/${projectId}/shared-data`, { signal })).items, [projectId]))
  const common = { projectId, sources }
  const source = rule.expected
  const from = source.from === 'shared' || source.from === 'table' ? source.from : 'output'
  const set = source.from === 'shared' ? data?.find((s) => `shared.${s.code}` === source.path) : undefined
  const actual = sources.find((s) => rule.actual.from === 'ref' && s.path === rule.actual.path)?.columns ?? []
  const other = from === 'output' && source.from === 'ref' ? sources.find((s) => s.path === source.path)?.columns ?? [] : []
  const names = source.from === 'shared' ? set?.columns.map((c) => ({ path: c.key, label: c.title })) ?? [] : from === 'output' ? other : []
  /** 同じ名前の列を、自動で対応させる */
  const pair = (candidates: readonly { path: string }[], of = actual): RowColumn[] => of.flatMap((a) => { const e = candidates.find((c) => c.path.toLowerCase() === a.path.toLowerCase()); return e ? [{ actual: a.path, expected: e.path }] : [] })
  const withColumns = (next: RowsRule, candidates: readonly { path: string }[]): RowsRule => { const columns = pair(candidates); return { ...next, columns: columns.length > 0 ? columns.map((c, i) => (i === 0 ? { ...c, key: true } : c)) : next.columns } }
  const change = (to: string): void => {
    if (to === 'shared') onChange({ ...rule, expected: { from: 'shared', path: 'shared.' } })
    else if (to === 'output') onChange({ ...rule, expected: { from: 'ref', path: 'steps.' } })
    else { const columns = actual.slice(0, 3).map((c, i): RowColumn => ({ actual: c.path, expected: c.path, ...(i === 0 && { key: true }) })); onChange({ ...rule, columns, expected: { from: 'table', rows: [Object.fromEntries(columns.map((c) => [c.expected, EMPTY]))] } }) }
  }
  const setColumn = (i: number, patch: Partial<RowColumn> | undefined): void => {
    const before = rule.columns[i]!
    const columns = rule.columns.flatMap((c, k) => (k !== i ? [c] : patch ? [{ ...c, ...patch }] : []))
    // その場で書く表では、期待の列の名前を実測の列に合わせ、入力した値を移す
    if (source.from !== 'table') return onChange({ ...rule, columns })
    const to = patch ? patch.actual ?? before.expected : undefined
    onChange({ ...rule, columns: patch?.actual ? columns.map((c, k) => (k === i ? { ...c, expected: to! } : c)) : columns, expected: { ...source, rows: source.rows.map((r) => { const { [before.expected]: v, ...rest } = r; return to ? { ...rest, [to]: v ?? EMPTY } : rest }) } })
  }
  const addColumn = (): void => {
    const free = actual.find((a) => !rule.columns.some((c) => c.actual === a.path))?.path ?? ''
    const columns = [...rule.columns, { actual: free, expected: source.from === 'table' ? free : names.find((n) => n.path === free)?.path ?? '', ...(rule.columns.length === 0 && { key: true }) }]
    onChange({ ...rule, columns, ...(source.from === 'table' && { expected: { ...source, rows: source.rows.map((r) => ({ ...r, [free]: r[free] ?? EMPTY })) } }) })
  }
  const column = (label: string, value: string, list: readonly { path: string; label: string }[], set: (v: string) => void): ReactNode => (
    <select aria-label={label} value={value} onChange={(e) => set(e.target.value)}>{!list.some((c) => c.path === value) && <option value={value}>{value || '（選んでください）'}</option>}{list.map((c) => <option key={c.path} value={c.path}>{c.label === c.path ? c.path : `${c.label}（${c.path}）`}</option>)}</select>
  )
  return <div className="rule">
    <div className="line">{head}<BindingField {...common} want={['table']} label={`${p}実測の明細`} value={rule.actual} onChange={(b) => b && onChange({ ...rule, actual: b })} /></div>
    <div className="line">期待する明細
      <select aria-label={`${p}期待する明細の種類`} value={from} onChange={(e) => change(e.target.value)}><option value="shared">共通データの行</option><option value="table">ここに書く</option><option value="output">前の工程の明細</option></select>
      {source.from === 'shared' && <>
        <select aria-label={`${p}共通データ`} value={source.path} onChange={(e) => { const next = data?.find((s) => `shared.${s.code}` === e.target.value); onChange(withColumns({ ...rule, expected: { from: 'shared', path: e.target.value } }, next?.columns.map((c) => ({ path: c.key })) ?? [])) }}>
          {!set && <option value={source.path}>{source.path === 'shared.' ? '（選んでください）' : source.path}</option>}{data?.map((s) => <option key={s.code} value={`shared.${s.code}`}>{s.name}</option>)}
        </select>
        <label className="check"><input type="checkbox" checked={!!source.match} onChange={(e) => onChange({ ...rule, expected: { from: 'shared', path: source.path, ...(e.target.checked && { match: { column: names[0]?.path ?? '', value: { from: 'ref', path: sources.find((s) => s.path.startsWith('expected.') || s.path.startsWith('input.'))?.path ?? 'run.id' } } }) } })} />ケースに合う行だけ</label>
        {source.match && <>列{column(`${p}絞り込む列`, source.match.column, names, (v) => onChange({ ...rule, expected: { ...source, match: { ...source.match!, column: v } } }))}が
          <BindingField {...common} label={`${p}絞り込む値`} value={source.match.value} onChange={(b) => b && onChange({ ...rule, expected: { ...source, match: { ...source.match!, value: b } } })} />の行</>}
      </>}
      {from === 'output' && <BindingField {...common} want={['table']} label={`${p}期待の明細`} value={source as Binding} onChange={(b) => b && onChange(withColumns({ ...rule, expected: b }, sources.find((s) => b.from === 'ref' && s.path === b.path)?.columns ?? []))} />}
    </div>
    <table className="list nested">
      <thead><tr><th>実測の列</th>{source.from !== 'table' && <th>期待の列</th>}<th title="この列の値が同じ行どうしを比べます">対応付け</th><th>比べ方</th><th /></tr></thead>
      <tbody>{rule.columns.map((c, i) => <tr key={i}>
        <td>{column(`${p}${i + 1}列目の実測の列`, c.actual, actual, (v) => setColumn(i, { actual: v }))}</td>
        {source.from !== 'table' && <td>{column(`${p}${i + 1}列目の期待の列`, c.expected, names, (v) => setColumn(i, { expected: v }))}</td>}
        <td><input type="checkbox" aria-label={`${p}${i + 1}列目で対応付ける`} disabled={!!rule.ordered} checked={!!c.key && !rule.ordered} onChange={(e) => setColumn(i, { key: e.target.checked || undefined })} /></td>
        <td><Options label={`${p}${i + 1}列目の`} value={c.options ?? {}} onChange={(options) => setColumn(i, { options })} /></td>
        <td><button type="button" aria-label={`${p}${i + 1}列目を削除`} onClick={() => setColumn(i, undefined)}>削除</button></td>
      </tr>)}</tbody>
    </table>
    <div className="line">
      <button type="button" onClick={addColumn}>＋ 比べる列</button>
      <label className="check"><input type="checkbox" checked={!!rule.ordered} onChange={(e) => onChange({ ...rule, ordered: e.target.checked || undefined })} />並び順で比べる</label>
      <label className="check"><input type="checkbox" checked={!!rule.allowExtra} onChange={(e) => onChange({ ...rule, allowExtra: e.target.checked || undefined })} />期待にない行があってもよい</label>
    </div>
    {source.from === 'table' && <>
      <table className="list nested"><thead><tr><th />{rule.columns.map((c) => <th key={c.expected}>{c.expected}</th>)}<th /></tr></thead>
        <tbody>{source.rows.map((r, i) => <tr key={i}><td className="num">{i + 1}</td>
          {rule.columns.map((c) => <td key={c.expected}><BindingField {...common} type={typeOf(actual.find((a) => a.path === c.actual)?.type)} label={`${p}期待の${i + 1}行目の${c.expected}`} value={r[c.expected]} onChange={(b) => b && onChange({ ...rule, expected: { ...source, rows: source.rows.map((x, k) => (k === i ? { ...x, [c.expected]: b } : x)) } })} /></td>)}
          <td><button type="button" aria-label={`${p}期待の${i + 1}行目を削除`} disabled={source.rows.length === 1} onClick={() => onChange({ ...rule, expected: { ...source, rows: source.rows.filter((_, k) => k !== i) } })}>削除</button></td></tr>)}</tbody></table>
      <button type="button" onClick={() => onChange({ ...rule, expected: { ...source, rows: [...source.rows, Object.fromEntries(rule.columns.map((c) => [c.expected, EMPTY]))] } })}>＋ 期待する行</button>
    </>}
  </div>
}
const typeOf = (t: Source['type'] | undefined): Source['type'] => (!t || t === 'select' ? 'text' : t)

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
