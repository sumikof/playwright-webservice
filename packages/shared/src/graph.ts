import type { Binding, ColumnDef, Definition, Edge, Rule, StepDef, WaitCheck, WaitRule } from './definition.js'
import type { StepStatus } from './execution-state.js'

/** 省略した依存を補う */
export function edgesOf(steps: readonly Pick<StepDef, 'key' | 'after'>[]): Map<string, Edge[]> {
  return new Map(steps.map((s, i) => [s.key, s.after ?? (i === 0 ? [] : [{ key: steps[i - 1]!.key }])]))
}

/** 直前の工程に続くだけの依存と、初日の指定を省く。同じ手順が、いつも同じ内容になるようにする */
export function normalizeSteps(steps: readonly StepDef[]): StepDef[] {
  return steps.map((s, i) => {
    const { after, day, ...rest } = s
    const implicit = !after || (i === 0 ? after.length === 0 : after.length === 1 && after[0]!.key === steps[i - 1]!.key && !after[0]!.branch)
    return { ...rest, ...(!implicit && { after: after.map((e) => ({ key: e.key, ...(e.branch && { branch: e.branch }) })) }), ...(day && { day }) } as StepDef
  })
}

/** 各工程より必ず先に終わる工程。循環があれば、その中の工程を返す */
export function ancestorsOf(steps: readonly Pick<StepDef, 'key' | 'after'>[]): { ancestors: Map<string, Set<string>>; cycle: string[] } {
  const edges = edgesOf(steps)
  const ancestors = new Map<string, Set<string>>()
  let rest = steps.map((s) => s.key)
  for (;;) {
    const ready = rest.filter((k) => edges.get(k)!.every((e) => ancestors.has(e.key) || !edges.has(e.key)))
    if (ready.length === 0) return { ancestors, cycle: rest }
    for (const k of ready) ancestors.set(k, new Set(edges.get(k)!.flatMap((e) => (ancestors.has(e.key) ? [e.key, ...ancestors.get(e.key)!] : []))))
    rest = rest.filter((k) => !ancestors.has(k))
  }
}

/** 前の工程の状態から、待っている工程をどうするかを決める。まだ決まらなければ undefined */
export function decide(edges: readonly Edge[], stateOf: (key: string) => { status: StepStatus; branch?: string | undefined }): 'start' | 'skip' | undefined {
  if (edges.length === 0) return 'start'
  const from = edges.map((e) => ({ ...stateOf(e.key), wanted: e.branch }))
  // 合流は、すべての枝の行方が決まるまで待つ。エラーや取消の後は始めない
  if (!from.every((f) => f.status === 'COMPLETED' || f.status === 'SKIPPED')) return undefined
  return from.some((f) => f.status === 'COMPLETED' && (!f.wanted || f.wanted === f.branch)) ? 'start' : 'skip'
}

/** 分岐の結果によっては対象外になる工程 */
export function conditionalSteps(steps: readonly Pick<StepDef, 'key' | 'after'>[]): Set<string> {
  const edges = edgesOf(steps)
  const memo = new Map<string, boolean>()
  const visit = (key: string): boolean => {
    const known = memo.get(key)
    if (known !== undefined) return known
    memo.set(key, false)
    const from = edges.get(key) ?? []
    const result = from.length > 0 && from.every((e) => !!e.branch || visit(e.key))
    memo.set(key, result)
    return result
  }
  return new Set(steps.map((s) => s.key).filter(visit))
}

export const mapRule = (rule: Rule, fn: (b: Binding) => Binding): Rule => {
  if ('all' in rule) return { all: rule.all.map((r) => mapRule(r, fn)) }
  if ('any' in rule) return { any: rule.any.map((r) => mapRule(r, fn)) }
  if ('not' in rule) return { not: mapRule(rule.not, fn) }
  return { ...rule, actual: fn(rule.actual), ...(rule.expected && { expected: fn(rule.expected) }), ...(rule.to && { to: fn(rule.to) }) }
}

export const mapWait = (rule: WaitRule, fn: (c: WaitCheck) => WaitCheck): WaitRule =>
  'all' in rule ? { all: rule.all.map((r) => mapWait(r, fn)) } : 'any' in rule ? { any: rule.any.map((r) => mapWait(r, fn)) } : fn(rule)
/** 待つ条件を、現れる順に並べる */
export const waitChecks = (rule: WaitRule): WaitCheck[] => ('all' in rule ? rule.all : 'any' in rule ? rule.any : undefined)?.flatMap(waitChecks) ?? [rule as WaitCheck]
/** waitChecks の順の成否から、全体が成り立つかを決める */
export function waitMet(rule: WaitRule, met: readonly boolean[]): boolean {
  let i = 0
  const visit = (r: WaitRule): boolean => {
    if ('all' in r) return r.all.map(visit).every(Boolean)
    if ('any' in r) return r.any.map(visit).some(Boolean)
    return met[i++] ?? false
  }
  return visit(rule)
}
/** 人の確認の工程も、待機として扱う。翌日以降の確認は、業務日付がその日になるまで終わらせない */
export const conditionOf = (s: StepDef & { kind: 'wait' | 'manual' }): WaitRule =>
  s.kind === 'wait' ? s.condition : { all: [...(s.day ? [{ kind: 'business_date', day: s.day } as const] : []), { kind: 'manual', label: s.instruction }] }

/** 定義と値が使う最後の営業日。日付を使わなければ undefined */
export function lastDay(def: Definition, values: readonly unknown[] = []): number | undefined {
  const days: number[] = []
  for (const s of def.steps) {
    if (s.day) days.push(s.day)
    if (s.kind !== 'wait' && s.kind !== 'manual') continue
    // 今日の時刻だけを待つなら、業務日付は要らない
    if (s.deadline?.day) days.push(s.deadline.day)
    for (const c of waitChecks(conditionOf(s))) if ('day' in c && (c.day > 0 || c.kind !== 'datetime')) days.push(c.day)
  }
  for (const [, n] of JSON.stringify([def, values]).matchAll(/"path":"day\.(\d{1,3})"/g)) days.push(Number(n))
  return days.length === 0 ? undefined : Math.max(...days)
}

/** 工程の中のすべての値の指定を置き換える */
export function mapBindings(step: StepDef, fn: (b: Binding) => Binding): StepDef {
  const inputs = (i: Record<string, Binding>): Record<string, Binding> => Object.fromEntries(Object.entries(i).map(([k, b]) => [k, fn(b)]))
  const base = { ...step, assertions: step.assertions.map((a) => ({ ...a, rule: mapRule(a.rule, fn) })) }
  switch (base.kind) {
    case 'operation':
    case 'procedure': return { ...base, inputs: inputs(base.inputs) }
    case 'set_variable': return { ...base, set: base.set.map((v) => ({ ...v, value: fn(v.value) })) }
    case 'branch': return { ...base, cases: base.cases.map((c) => ({ ...c, when: mapRule(c.when, fn) })) }
    case 'wait': return { ...base, condition: mapWait(base.condition, (c) => (c.kind === 'query' ? { ...c, inputs: inputs(c.inputs), until: mapRule(c.until, fn) } : c.kind === 'signal' ? { ...c, key: fn(c.key) } : c)) }
    case 'verify':
    case 'manual': return base
  }
}

export interface Procedure { name: string; definition: Definition }
export const MAX_DEPTH = 5
/** 展開した後の工程の数の上限 */
export const MAX_STEPS = 500
/** 展開できない理由。key は呼び出し元の工程 */
export interface ExpandIssue { key: string; message: string }

/**
 * 共通手順を、呼び出した場所に展開する。中の工程は ship/confirm のように表す。
 * 呼び出しの工程は、中がすべて終わった印として残し、共通手順の変数を出力に持つ。
 */
export function expand(def: Definition, procedures: ReadonlyMap<string, Procedure>): { definition: Definition; issues: ExpandIssue[]; tooLarge?: true } {
  const issues: ExpandIssue[] = []
  if (!def.steps.some((s) => s.kind === 'procedure')) return { definition: def, issues }

  // 組み立ててから数えると、入れ子の掛け算でメモリを使い切る
  let count = 0
  const exposed = new Set<string>()
  const tooMany = `共通手順を展開すると、工程が${MAX_STEPS}件を超えます`
  const visit = (steps: readonly StepDef[], trail: readonly string[]): StepDef[] =>
    steps.flatMap((step, i): StepDef[] => {
      if (++count > MAX_STEPS) return []
      if (step.kind !== 'procedure') return [step.after || i === 0 ? step : { ...step, after: [{ key: steps[i - 1]!.key }] }]
      const fail = (message: string): StepDef[] => { issues.push({ key: step.key, message }); return [step] }
      const found = procedures.get(step.procedureId)
      if (!found) return fail('共通手順が見つかりません')
      if (trail.includes(step.procedureId)) return fail(`共通手順「${found.name}」が、自分自身を呼び出しています`)
      if (trail.length >= MAX_DEPTH) return fail(`共通手順の入れ子は${MAX_DEPTH}段までです`)
      const entry = step.after ?? (i === 0 ? [] : [{ key: steps[i - 1]!.key }])
      const own = visit(found.definition.steps, [...trail, step.procedureId])
      const columns = new Map(found.definition.columns.map((c) => [c.key, c]))
      for (const c of columns.values()) if (c.required && !step.inputs[c.key]) issues.push({ key: step.key, message: `${step.name}: 入力「${c.title}」が割り当てられていません` })
      for (const c of columns.values()) if (c.sensitive && step.inputs[c.key] && isSecretConstant({ ...step.inputs[c.key]!, sensitive: true })) exposed.add(step.key)
      const inner = own.map((s, k): StepDef => {
        const edges = s.after ?? (k === 0 ? [] : [{ key: own[k - 1]!.key }])
        const moved = mapBindings(s, (b) => {
          const r = rebind(b, step.key, step.inputs, columns, step.day ?? 0)
          if (isSecretConstant(r)) exposed.add(step.key)
          return r
        })
        const later = (d: { day: number; time: string }) => ({ ...d, day: d.day + (step.day ?? 0) })
        return {
          ...moved, key: `${step.key}/${s.key}`, name: `${step.name} / ${s.name}`,
          ...(moved.kind === 'set_variable' && { set: moved.set.map((v) => ({ ...v, name: `${step.key}/${v.name}` })) }),
          ...(moved.kind === 'wait' && step.day && { condition: mapWait(moved.condition, (c) => ('day' in c ? { ...c, day: c.day + step.day! } : c)) }),
          ...((moved.kind === 'wait' || moved.kind === 'manual') && moved.deadline && { deadline: later(moved.deadline) }),
          after: edges.length === 0 ? entry : edges.map((e) => ({ ...e, key: `${step.key}/${e.key}` })),
          ...((s.day || step.day) && { day: (s.day ?? 0) + (step.day ?? 0) }),
        } as StepDef
      })
      return [...inner, { ...step, inputs: {}, after: inner.length === 0 ? entry : inner.map((s) => ({ key: s.key })) }]
    })
  const steps = visit(def.steps, [])
  // 途中で打ち切った手順は使わせない。打ち切りが原因のほかの誤りも出さない
  if (count > MAX_STEPS) return { definition: def, issues: [{ key: '', message: tooMany }], tooLarge: true }
  for (const key of exposed) issues.push({ key, message: '機密の入力に、固定値は使えません。手順を見る人に値が見えるためです。機密の列か、環境別の値に登録した秘密値を参照してください' })
  return { definition: { ...def, steps }, issues }
}

const isSecretConstant = (b: Binding): boolean => !!b.sensitive && b.from === 'const' && !['ref', 'unset', 'null', 'empty'].includes(b.value.k)

/** 共通手順の中の参照を、呼び出し元から見た参照に直す */
function rebind(b: Binding, prefix: string, inputs: Record<string, Binding>, columns: ReadonlyMap<string, ColumnDef>, days: number): Binding {
  const path = b.from === 'ref' ? b.path : b.value.k === 'ref' ? b.value.path : undefined
  if (path === undefined) return b
  const [head, name = ''] = path.split('.')
  if (head === 'steps') return { ...b, from: 'ref', path: `steps.${prefix}/${path.slice(6)}` }
  // 共通手順の中の D0 は、呼び出す工程の日
  if (head === 'day') return { ...b, from: 'ref', path: `day.${Number(name) + days}` }
  // id と date は、試行に1つの値
  if (head === 'run' && name !== 'id' && name !== 'date') return { ...b, from: 'ref', path: `run.${prefix}/${path.slice(4)}` }
  if (head !== 'input' && head !== 'expected') return b
  const given: Binding = (Object.hasOwn(inputs, name) ? inputs[name] : undefined) ?? { from: 'const', value: { k: 'unset' } }
  return columns.get(name)?.sensitive || b.sensitive ? { ...given, sensitive: true } : given
}
