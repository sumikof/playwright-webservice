import { type Check, type CompareOp, type CompareOptions, type RoundMode, type Rule, UNARY_OPS } from '@pws/shared'
import type { ReactNode } from 'react'
import { BindingField, EMPTY, type Source } from './BindingField'

const OPS: Record<CompareOp, string> = {
  eq: '等しい', ne: '等しくない', lt: 'より小さい', lte: '以下', gt: 'より大きい', gte: '以上', between: '範囲内', contains: 'を含む', notContains: 'を含まない', startsWith: 'で始まる', matches: '正規表現に合う',
  isNull: 'NULLである', isNotNull: 'NULLでない', isEmpty: '空文字である', isNotEmpty: '空文字でない', isBlank: 'NULLか空文字', isNotBlank: '値がある',
}
const ROUND: Record<RoundMode, string> = { halfUp: '四捨五入', down: '切捨て', up: '切上げ', halfEven: '偶数丸め' }

export const shortName = (s: Source): string => s.label.split(' › ').at(-1)!
export const newCheck = (sources: readonly Source[]): Check => ({ op: 'eq', actual: { from: 'ref', path: sources.find((s) => s.path.startsWith('steps.'))?.path ?? sources[0]?.path ?? 'run.id' }, expected: EMPTY })
const ORDERED: ReadonlySet<CompareOp> = new Set(['lt', 'lte', 'gt', 'gte', 'between'])

/** 1つの比較を編集する4つのセル(実測値・条件・期待値・比べ方) */
export function CheckFields({ projectId, label: p, rule, sources, onChange }: { projectId: string; label: string; rule: Rule; sources: readonly Source[]; onChange: (rule: Check, source?: Source) => void }): ReactNode {
  if (!('op' in rule)) return <td colSpan={4} className="muted">複数の条件を組み合わせています。画面での編集は Phase 3 で対応します</td>
  const set = (patch: Partial<Check>): void => onChange({ ...rule, ...patch })
  const source = sources.find((x) => rule.actual.from === 'ref' && x.path === rule.actual.path)
  const typed = { type: source?.type === 'select' ? 'text' : source?.type ?? 'text', guess: ORDERED.has(rule.op) } as const
  const change = (op: CompareOp): void => {
    const { expected, to, ...rest } = rule
    onChange({ ...rest, op, ...(!UNARY_OPS.has(op) && { expected: expected ?? EMPTY }), ...(op === 'between' && { to: to ?? EMPTY }) })
  }
  return <>
    <td><BindingField {...{ projectId, sources }} label={`${p}実測値`} value={rule.actual} onChange={(b) => b && onChange({ ...rule, actual: b }, sources.find((x) => b.from === 'ref' && x.path === b.path))} /></td>
    <td><select aria-label={`${p}条件`} value={rule.op} onChange={(e) => change(e.target.value as CompareOp)}>{Object.entries(OPS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>
    <td>
      {!UNARY_OPS.has(rule.op) && <BindingField {...{ projectId, sources, ...typed }} label={`${p}期待値`} value={rule.expected} onChange={(b) => b && set({ expected: b })} />}
      {rule.op === 'between' && <>〜<BindingField {...{ projectId, sources, ...typed }} label={`${p}上限`} value={rule.to} onChange={(b) => b && set({ to: b })} /></>}
    </td>
    <td><Options label={p} value={rule.options ?? {}} onChange={(options) => set({ options })} /></td>
  </>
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
