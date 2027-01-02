import { formatCell } from './cell-value.js'
import { type Binding, type CalcFn, type Definition, REGISTERED, type Rule, type StepDef, UNARY_OPS, type WaitRule } from './definition.js'
import { OP_TEXT } from './labels.js'

export const CALC_TEXT: Record<CalcFn, string> = {
  add: '＋ 足す', sub: '− 引く', mul: '× 掛ける', div: '÷ 割る', sum: '合計', min: '最小', max: '最大', length: '件数・文字数', addBusinessDays: '営業日を加える',
  monthEnd: '月末日（〜か月後）', monthEndBusinessDay: '月末営業日（〜か月後）', fiscalYearEnd: '年度末日（〜年度後）', fiscalYearEndBusinessDay: '年度末営業日（〜年度後）',
}
const SIGN: Partial<Record<CalcFn, string>> = { add: '+', sub: '-', mul: '×', div: '÷' }

/** 値の指定を、人が読む1行にする。保存済みの版の内容を示すために使う */
export function bindingText(b: Binding): string {
  if (b.from === 'const') return formatCell(b.value) || '（未設定）'
  if (b.from === 'ref') return `{${b.path}}`
  const args = b.args.map(bindingText)
  const sign = SIGN[b.fn]
  return sign ? `(${args.join(` ${sign} `)})` : `${CALC_TEXT[b.fn].replace(/（.*/, '')}(${args.join(', ')})`
}
const inputsText = (inputs: Record<string, Binding>): string => Object.entries(inputs).map(([k, v]) => `${k} = ${bindingText(v)}`).join('、')

export function ruleText(r: Rule): string {
  if ('all' in r) return `すべて: ${r.all.map(ruleText).join(' / ')}`
  if ('any' in r) return `どれか: ${r.any.map(ruleText).join(' / ')}`
  if ('not' in r) return `次が成り立たない: ${ruleText(r.not)}`
  if ('registered' in r) return `${REGISTERED[r.registered]?.title ?? r.registered}（${inputsText(r.args)}）`
  if ('set' in r) return `${bindingText(r.actual)} が ${r.list.map(bindingText).join('、')} ${r.set === 'equal' ? 'と順序を問わず一致' : 'をすべて含む'}`
  if ('each' in r) return `${bindingText(r.of)} の${r.each === 'every' ? 'すべての行' : 'どれかの行'}で ${ruleText(r.rule)}`
  if ('rows' in r) {
    const expected = r.expected.from === 'table' ? `その場の表（${r.expected.rows.length}行）` : r.expected.from === 'shared' ? `共通データ ${r.expected.path}${r.expected.match ? `（${r.expected.match.column} = ${bindingText(r.expected.match.value)}）` : ''}` : bindingText(r.expected)
    return `明細 ${bindingText(r.actual)} が ${expected} と一致（列: ${r.columns.map((c) => `${c.actual}${c.actual === c.expected ? '' : `=${c.expected}`}${c.key ? '*' : ''}`).join('、')}${r.ordered ? '、並び順で比べる' : ''}${r.allowExtra ? '、余分な行を許す' : ''}）`
  }
  const o = r.options
  const extra = o ? [o.trim && '前後の空白を除く', o.nfkc && '全角・半角をそろえる', o.round && `小数${o.round.digits}桁に丸める`, o.tolerance && `許容差 ${o.tolerance}`, o.emptyEqualsNull && '空文字もNULLとする'].filter(Boolean) : []
  const expected = UNARY_OPS.has(r.op) ? '' : r.op === 'in' ? r.list?.map(bindingText).join('、') : r.expected && `${bindingText(r.expected)}${r.op === 'between' && r.to ? ` 〜 ${bindingText(r.to)}` : ''}`
  return `${bindingText(r.actual)}　${OP_TEXT[r.op]}${expected ? `　${expected}` : ''}${extra.length > 0 ? `（${extra.join('、')}）` : ''}`
}
export function waitRuleText(r: WaitRule): string {
  if ('all' in r) return r.all.map(waitRuleText).join(' と ')
  if ('any' in r) return r.any.map(waitRuleText).join(' か ')
  switch (r.kind) {
    case 'datetime': return `D${r.day} の ${r.time}`
    case 'business_date': return `業務日付が D${r.day} になる`
    case 'batch': return `D${r.day} のバッチ「${r.key}」の終了`
    case 'query': return `照会の結果が ${ruleText(r.until)}`
    case 'signal': return `通知「${bindingText(r.key)}」`
    case 'manual': return r.label
  }
}

/** 工程に割り当てた値や条件 */
export function stepLines(s: StepDef, def?: Pick<Definition, 'steps'>): string[] {
  const own = ((): string[] => {
    switch (s.kind) {
      case 'operation': case 'procedure': return Object.entries(s.inputs).map(([k, v]) => `${k} ← ${bindingText(v)}`)
      case 'set_variable': return s.set.map((x) => `${x.name} ← ${bindingText(x.value)}`)
      case 'branch': return [...s.cases.map((c) => `「${c.branch}」: ${ruleText(c.when)}`), `それ以外は「${s.otherwise}」`]
      case 'wait': return [waitRuleText(s.condition)]
      case 'manual': return [s.instruction]
      case 'verify': return []
    }
  })()
  const after = s.after && def ? [`前の工程: ${s.after.map((e) => `${def.steps.find((x) => x.key === e.key)?.name ?? e.key}${e.branch ? `「${e.branch}」` : ''}`).join('、') || 'なし'}`] : []
  return [...after, ...own]
}
