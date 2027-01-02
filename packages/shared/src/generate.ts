import { type CellValue, formatCell, parseCell, UNDECIDED, UNSET } from './cell-value.js'
import type { ColumnDef, Values } from './definition.js'
import { ruleOf } from './definition.js'

/** 生成の計算。同じ条件と種からは、いつも同じケースになる。規則を変えたら版を上げる */
export const GENERATION_VERSION = 2
export const MAX_GENERATED = 5000
/** 全組合せで調べる上限。除外した後の件数は MAX_GENERATED まで */
const MAX_SCAN = 200_000
const MAX_PAIRS = 30_000
const MAX_SEARCH = 200_000
export const GENERATION_METHODS = ['boundary', 'equivalence', 'decision_table', 'all_combinations', 'pairwise', 'state_transition'] as const
export type GenerationMethod = (typeof GENERATION_METHODS)[number]

/** 因子の取りうる値。invalid は業務として受け付けないはずの値で、ほかの因子とは組み合わせず1つずつ試す */
export interface Level { value: CellValue; label?: string | undefined; invalid?: boolean | undefined }
export interface Factor { column: string; levels: Level[] }
/** 列の値が、並べた値のどれかであること */
export interface When { column: string; values: CellValue[] }
export interface Exclusion { when: When[]; reason: string }
/** 条件が全て成り立つケースの期待値。上から順に、列ごとに最初に当てはまったものを使う */
export interface Expectation { when: When[]; set: Values }
interface Common { /** 変えない列の値。代表値 */ base: Values; expectations: Expectation[]; /** 期待値を確かめない列 */ ignored: string[] }
export interface FactorGeneration extends Common {
  method: Exclude<GenerationMethod, 'state_transition'>
  factors: Factor[]
  exclusions: Exclusion[]
  /** デシジョンテーブルで、どの規則にも当てはまらない組合せもケースにする */
  gaps?: boolean | undefined
}
export interface StateGeneration extends Common {
  method: 'state_transition'
  transitions: { from: string; event: string; to: string }[]
  columns: { from: string; event: string; /** 2回目の操作。続けて2回の遷移を試すときだけ */ next?: string | undefined; to: string }
  /** 続けて試す遷移の数 */
  length: 1 | 2
  /** 定義のない状態と操作の組も、期待値を未確定としてケースにする */
  undefined?: boolean | undefined
}
export type Generation = FactorGeneration | StateGeneration
export interface GeneratedCase { name: string; values: Values; undecided: boolean }
export interface Generated {
  cases: GeneratedCase[]
  excluded: { reason: string; count: number }[]
  /** 除外した条件のために、どのケースにも現れない値や2つの値の組 */
  infeasible: string[]
  /** 人に知らせること */
  notes: string[]
}
export class GenerationError extends Error {}

const keyOf = (v: CellValue): string => `${v.k}:${formatCell(v)}`
const matches = (when: readonly When[], values: Values): boolean => when.every((w) => { const k = keyOf(values[w.column] ?? UNSET); return w.values.some((v) => keyOf(v) === k) })

export function generate(g: Generation, columns: readonly ColumnDef[], seed: number): Generated {
  const defs = new Map(columns.map((c) => [c.key, c]))
  const need = (key: string): ColumnDef => { const c = defs.get(key); if (!c) throw new GenerationError(`列 ${key} がありません`); return c }
  for (const w of [...(g.method === 'state_transition' ? [] : g.exclusions), ...g.expectations].flatMap((x) => x.when)) need(w.column)
  const raw = g.method === 'state_transition' ? fromStates(g, need) : fromFactors(g, need, seed)
  const expected = columns.filter((c) => c.role === 'expected' && !g.ignored.includes(c.key))
  const fixed = Object.fromEntries(Object.entries(g.base).filter(([k, v]) => defs.has(k) && defs.get(k)!.role !== 'expected' && v.k !== 'unset'))
  const seen = new Set<string>()
  const cases: GeneratedCase[] = []
  for (const c of raw.cases) {
    const values: Values = { ...fixed, ...c.values }
    // 値が同じケースは1件にする。代表値が境界値と重なるときなど
    const id = JSON.stringify(Object.entries(values).filter(([, v]) => v.k !== 'unset').map(([k, v]) => [k, keyOf(v)]).sort())
    if (seen.has(id)) continue
    seen.add(id)
    const hits = g.expectations.filter((e) => matches(e.when, values))
    for (const e of expected) {
      if (values[e.key] !== undefined) continue
      // 期待値は推測しない。条件に当てはまるものがなければ、人が決めるまで未確定とする
      values[e.key] = hits.find((h) => h.set[e.key] !== undefined)?.set[e.key] ?? UNDECIDED
    }
    cases.push({ name: c.name.slice(0, 200), values: Object.fromEntries(Object.entries(values).filter(([, v]) => v.k !== 'unset')), undecided: expected.some((e) => values[e.key] === UNDECIDED) })
  }
  if (cases.length > MAX_GENERATED) throw tooMany(cases.length)
  return { ...raw, cases }
}
const tooMany = (n: number): GenerationError => new GenerationError(`${n.toLocaleString('en')}件になります。一度に作れるのは${MAX_GENERATED.toLocaleString('en')}件までです。値を減らすか、ペアワイズを使ってください`)
type Raw = Omit<Generated, 'cases'> & { cases: { name: string; values: Values }[] }

function fromFactors(g: FactorGeneration, need: (key: string) => ColumnDef, seed: number): Raw {
  if (g.factors.length === 0) throw new GenerationError('変える列を選んでください')
  if (new Set(g.factors.map((f) => f.column)).size !== g.factors.length) throw new GenerationError('同じ列が2回選ばれています')
  const titles = g.factors.map((f) => need(f.column).title)
  g.factors.forEach((f, i) => {
    if (f.levels.length === 0) throw new GenerationError(`「${titles[i]}」の値がありません`)
    if (new Set(f.levels.map((l) => keyOf(l.value))).size !== f.levels.length) throw new GenerationError(`「${titles[i]}」に同じ値が2回あります`)
  })
  for (const e of g.exclusions) {
    if (e.when.length === 0) throw new GenerationError('除外する条件を選んでください')
    if (e.reason.trim() === '') throw new GenerationError('除外する理由を入力してください')
  }
  const text = (l: Level, i: number): string => {
    // 名前は閲覧者にも見えるため、機密の値は番号で示す
    if (need(g.factors[i]!.column).sensitive) return `${titles[i]}=値${g.factors[i]!.levels.indexOf(l) + 1}`
    const shown = formatCell(l.value, ruleOf(need(g.factors[i]!.column))) || '（未設定）'; return `${titles[i]}=${shown.length > 40 ? `${shown.slice(0, 20)}…` : shown}${l.label ? `（${l.label}）` : ''}` }
  const excluded = new Map<string, number>()
  const why = (values: Values): string | undefined => g.exclusions.find((e) => matches(e.when, values))?.reason
  const keep = (values: Values): boolean => { const r = why({ ...g.base, ...values }); if (r !== undefined) excluded.set(r, (excluded.get(r) ?? 0) + 1); return r === undefined }
  const valuesOf = (levels: readonly Level[]): Values => Object.fromEntries(levels.map((l, i) => [g.factors[i]!.column, l.value]))
  const nameOf = (levels: readonly Level[]): string => levels.map(text).join(' / ')
  const valid = g.factors.map((f) => f.levels.filter((l) => !l.invalid))
  /** その列だけを変え、ほかは代表値。代表値がなければ、受け付けるはずの最初の値 */
  const normal: Values = Object.fromEntries(g.factors.map((f, i) => [f.column, g.base[f.column] ?? valid[i]![0]?.value ?? f.levels[0]!.value]))
  const single = (l: Level, i: number): Raw['cases'] => { const values = { ...normal, [g.factors[i]!.column]: l.value }; return keep(values) ? [{ name: text(l, i), values }] : [] }
  const done = (cases: Raw['cases'], infeasible: string[] = [], notes: string[] = []): Raw => ({ cases, infeasible, notes, excluded: [...excluded].map(([reason, count]) => ({ reason, count })) })

  if (g.method === 'boundary' || g.method === 'equivalence') return done([...(keep(normal) ? [{ name: '代表値', values: normal }] : []), ...g.factors.flatMap((f, i) => f.levels.flatMap((l) => single(l, i)))])

  const size = (sets: readonly Level[][]): number => sets.reduce((n, s) => n * s.length, 1)
  const scan = function* (sets: readonly Level[][]): Generator<Level[]> {
    const n = size(sets)
    if (n > MAX_SCAN) throw new GenerationError(`組合せが${n.toLocaleString('en')}通りあり、多すぎます（${MAX_SCAN.toLocaleString('en')}通りまで）。値を減らしてください`)
    for (let i = 0; i < n; i++) { let rest = i; const row: Level[] = []; for (let f = sets.length - 1; f >= 0; f--) { row[f] = sets[f]![rest % sets[f]!.length]!; rest = Math.floor(rest / sets[f]!.length) } yield row }
  }

  if (g.method === 'decision_table') {
    const rules = g.expectations
    if (rules.length === 0) throw new GenerationError('規則を1つ以上加えてください')
    const picked = new Map<number, { levels: Level[]; alone: boolean }>()
    const overlaps = new Map<string, string>()
    const gaps: Level[][] = []
    for (const levels of scan(g.factors.map((f) => f.levels))) {
      const values = { ...g.base, ...valuesOf(levels) }
      if (!keep(valuesOf(levels))) continue
      const hits = rules.flatMap((r, i) => (matches(r.when, values) ? [i] : []))
      if (hits.length === 0) gaps.push(levels)
      // 重なる規則の結果が違えば、どちらが正しいかを人が決める
      for (const b of hits.slice(1)) if (JSON.stringify(rules[hits[0]!]!.set) !== JSON.stringify(rules[b]!.set)) overlaps.set(`${hits[0]}-${b}`, `規則${hits[0]! + 1}と規則${b + 1}が重なり、期待値が違います（例: ${nameOf(levels)}）。先の規則を使います`)
      for (const i of hits) { const now = picked.get(i); if (!now || (!now.alone && hits.length === 1)) picked.set(i, { levels, alone: hits.length === 1 }) }
    }
    const notes = [...overlaps.values()].slice(0, 20)
    rules.forEach((_, i) => { if (!picked.has(i)) notes.push(`規則${i + 1}に当てはまる組合せがありません`) })
    if (gaps.length > 0) notes.push(`どの規則にも当てはまらない組合せが${gaps.length.toLocaleString('en')}件あります（例: ${nameOf(gaps[0]!)}）`)
    const named = (levels: Level[], prefix: string) => ({ name: `${prefix} ${nameOf(levels)}`, values: valuesOf(levels) })
    return done([...rules.flatMap((_, i) => (picked.has(i) ? [named(picked.get(i)!.levels, `規則${i + 1}`)] : [])), ...(g.gaps ? gaps.map((l) => named(l, '規則なし')) : [])], [], notes)
  }

  const empty = valid.findIndex((v) => v.length === 0)
  if (empty >= 0) throw new GenerationError(`「${titles[empty]}」に、受け付けるはずの値がありません`)
  const invalids = (): Raw['cases'] => g.factors.flatMap((f, i) => f.levels.filter((l) => l.invalid).flatMap((l) => single(l, i)))
  if (g.method === 'all_combinations') {
    const cases: Raw['cases'] = []
    for (const levels of scan(valid)) if (keep(valuesOf(levels))) cases.push({ name: nameOf(levels), values: valuesOf(levels) })
    if (cases.length > MAX_GENERATED) throw tooMany(cases.length)
    return done([...cases, ...invalids()])
  }
  const { rows, infeasible } = pairwise(valid, (partial) => why({ ...g.base, ...partial }) === undefined, g, seed, text)
  return done([...rows.map((levels) => ({ name: nameOf(levels), values: valuesOf(levels) })), ...invalids()], infeasible)
}

/** 種から決まる乱数（mulberry32） */
function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** どの2つの因子についても、値の全ての組が少なくとも1件に現れるように選ぶ。除外のために作れない組は、作れないと確かめてから一覧にする */
function pairwise(sets: readonly Level[][], allowed: (values: Values) => boolean, g: FactorGeneration, seed: number, text: (l: Level, i: number) => string): { rows: Level[][]; infeasible: string[] } {
  const n = sets.length
  const rand = random(seed)
  const offsets: number[] = []
  let total = 0
  for (const s of sets) { offsets.push(total); total += s.length }
  const id = (a: number, x: number, b: number, y: number): number => (a < b ? (offsets[a]! + x) * total + offsets[b]! + y : (offsets[b]! + y) * total + offsets[a]! + x)
  const open = new Map<number, [number, number, number, number]>()
  let count = 0
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) count += sets[a]!.length * sets[b]!.length
  if (count > MAX_PAIRS) throw new GenerationError(`2つの値の組が${count.toLocaleString('en')}件あり、多すぎます（${MAX_PAIRS.toLocaleString('en')}件まで）。値を減らしてください`)
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let x = 0; x < sets[a]!.length; x++) for (let y = 0; y < sets[b]!.length; y++) open.set(id(a, x, b, y), [a, x, b, y])

  // 途中までの組合せが除外に当たるかは、条件の列が全て決まったものだけで判定する
  const column = g.factors.map((f) => f.column)
  const index = new Map(column.map((c, i) => [c, i]))
  const rules = g.exclusions.map((e) => [...new Set(e.when.flatMap((w) => index.get(w.column) ?? []))])
  const fits = (row: readonly (number | undefined)[], changed: number): boolean => {
    if (!rules.some((r) => (r.includes(changed) || r.length === 0) && r.every((i) => row[i] !== undefined))) return true
    // 決まっていない列は、除外の条件に当たらない値にしておく
    return allowed(Object.fromEntries(row.map((x, i) => [column[i]!, x === undefined ? NEVER : sets[i]![x]!.value])))
  }
  let steps = 0
  /** 残りの列を埋めて、除外に当たらない1件を作る。できなければ undefined */
  const complete = (row: (number | undefined)[], order: number[], at = 0): number[] | undefined => {
    if (++steps > MAX_SEARCH) throw new GenerationError('除外の条件が複雑で、作れる組合せを決められません。除外を減らすか、値を減らしてください')
    while (at < order.length && row[order[at]!] !== undefined) at++
    if (at === order.length) return row as number[]
    const f = order[at]!
    const gain = sets[f]!.map((_, x) => { let hit = 0; for (let o = 0; o < n; o++) if (o !== f && row[o] !== undefined && open.has(id(f, x, o, row[o]!))) hit++; return { x, hit, r: rand() } }).sort((p, q) => q.hit - p.hit || p.r - q.r)
    for (const { x } of gain) {
      const next = [...row]
      next[f] = x
      if (!fits(next, f)) continue
      const full = complete(next, order, at + 1)
      if (full) return full
    }
    return undefined
  }
  const rows: Level[][] = []
  const infeasible: string[] = []
  if (n === 1) return { rows: sets[0]!.map((l) => [l]).filter(([l]) => allowed({ [column[0]!]: l!.value })), infeasible }
  const tries = Math.max(1, Math.min(12, Math.floor(60_000 / count)))
  while (open.size > 0) {
    const [pair] = open.values()
    const [a, x, b, y] = pair!
    const start = Array.from({ length: n }, (_, i) => (i === a ? x : i === b ? y : undefined))
    let best: number[] | undefined
    let bestHit = 0
    if (fits(start, a) && fits(start, b)) {
      for (let t = 0; t < tries; t++) {
        steps = 0
        const order = sets.map((_, i) => ({ i, r: rand() })).sort((p, q) => p.r - q.r).map((o) => o.i)
        const row = complete(start, order)
        // 1度で見つからなければ、どの順に埋めても作れない
        if (!row) break
        let hit = 0
        for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) if (open.has(id(p, row[p]!, q, row[q]!))) hit++
        if (hit > bestHit) { best = row; bestHit = hit }
      }
    }
    if (!best) {
      infeasible.push(`${text(sets[a]![x]!, a)} と ${text(sets[b]![y]!, b)}`)
      open.delete(id(a, x, b, y))
      continue
    }
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) open.delete(id(p, best[p]!, q, best[q]!))
    rows.push(best.map((v, i) => sets[i]![v]!))
    if (rows.length > MAX_GENERATED) throw tooMany(rows.length)
  }
  return { rows, infeasible }
}
/** どの条件の値とも一致しない、まだ決まっていない列の印 */
const NEVER = { k: 'undecided' } as unknown as CellValue

function fromStates(g: StateGeneration, need: (key: string) => ColumnDef): Raw {
  const { from, event, next, to } = g.columns
  if (g.transitions.length === 0) throw new GenerationError('遷移を1つ以上加えてください')
  const used = [from, event, to, ...(g.length === 2 ? [next ?? ''] : [])]
  if (used.some((c) => !c)) throw new GenerationError('状態と操作を入れる列を選んでください')
  if (new Set(used).size !== used.length) throw new GenerationError('状態と操作には、それぞれ別の列を選んでください')
  const cell = (key: string, v: string): CellValue => parseCell(v, ruleOf(need(key)))
  const byKey = new Map<string, string>()
  for (const t of g.transitions) {
    if (!t.from || !t.event || !t.to) throw new GenerationError('遷移の「前の状態」「操作」「後の状態」を入力してください')
    const k = JSON.stringify([t.from, t.event])
    if (byKey.has(k)) throw new GenerationError(`「${t.from}」で「${t.event}」をした後の状態が、2つ定義されています`)
    byKey.set(k, t.to)
  }
  const states = [...new Set(g.transitions.flatMap((t) => [t.from, t.to]))]
  const events = [...new Set(g.transitions.map((t) => t.event))]
  const cases: Raw['cases'] = []
  // 名前は閲覧者にも見えるため、機密の列の値は出さない
  const hide = (key: string, v: string): string => (need(key).sensitive ? '＊＊＊' : v)
  const path = (a: { from: string; event: string; to: string }): string => `${hide(from, a.from)} → ${hide(event, a.event)} → ${hide(to, a.to)}`
  if (g.length === 1) for (const t of g.transitions) cases.push({ name: path(t), values: { [from]: cell(from, t.from), [event]: cell(event, t.event), [to]: cell(to, t.to) } })
  else for (const a of g.transitions) for (const b of g.transitions) if (a.to === b.from) cases.push({ name: `${path(a)} → ${hide(next!, b.event)} → ${hide(to, b.to)}`, values: { [from]: cell(from, a.from), [event]: cell(event, a.event), [next!]: cell(next!, b.event), [to]: cell(to, b.to) } })
  const missing = states.flatMap((s) => events.filter((e) => !byKey.has(JSON.stringify([s, e]))).map((e) => [s, e] as const))
  if (g.undefined) for (const [s, e] of missing) cases.push({ name: `${hide(from, s)} → ${hide(event, e)} → ？（定義のない遷移）`, values: { [from]: cell(from, s), [event]: cell(event, e), [to]: UNDECIDED } })
  const reached = new Set([states[0]!])
  for (const s of reached) for (const t of g.transitions) if (t.from === s) reached.add(t.to)
  const notes = states.some((s) => !reached.has(s)) ? [`最初の状態「${hide(from, states[0]!)}」からたどり着けない状態があります: ${states.filter((s) => !reached.has(s)).map((s) => hide(from, s)).join('、')}`] : []
  const alone = g.length === 2 ? g.transitions.filter((t) => !g.transitions.some((u) => u.from === t.to || u.to === t.from)) : []
  if (alone.length > 0) notes.push(`前後につながる遷移がないため、2回続けるケースに含まれない遷移が${alone.length.toLocaleString('en')}件あります: ${alone.slice(0, 10).map(path).join('、')}${alone.length > 10 ? ' ほか' : ''}。1回の遷移でも作ってください`)
  if (!g.undefined && missing.length > 0) notes.push(`定義のない状態と操作の組が${missing.length.toLocaleString('en')}件あります（例: ${hide(from, missing[0]![0])} で ${hide(event, missing[0]![1])}）`)
  return { cases, excluded: [], infeasible: [], notes }
}

// ---- 値の候補 ----

export interface Range { min?: string | undefined; max?: string | undefined; /** 数値の刻み */ step?: string | undefined
  /** NULL と空文字。受け付ける値として試すか、受け付けない値として試すか */ blanks?: 'valid' | 'invalid' | undefined
  /** 文字の列で、受け付ける文字種。指定すると、ほかの文字種を受け付けない値にする */ kinds?: readonly CharKind[] | undefined
}
export const CHAR_KINDS = { digit: ['半角数字', '0123456789'], alpha: ['半角英字', 'ABCabcXYZxyz'], symbol: ['半角記号', '!"#$%&\'()<>'], kana: ['半角カナ', 'ｱｲｳｴｵｶﾞｷﾞﾊﾟ'], wide: ['全角（漢字・かな）', '漢字かなカナ長音ー'], wideAlnum: ['全角英数字', 'ＡＢＣａｂｃ１２３'], space: ['空白を含む', 'A　B C'], extended: ['環境依存文字・絵文字', '①㈱髙﨑𠮷😀'] } as const
export type CharKind = keyof typeof CHAR_KINDS
/** 列の型と範囲から、試す値の候補を出す。文字の列では、範囲は桁数を表す */
export function candidates(method: GenerationMethod, column: ColumnDef, { min, max, step, blanks, kinds }: Range = {}): Level[] {
  const out: Level[] = []
  const add = (value: CellValue | undefined, label?: string, invalid?: boolean): void => {
    if (value && !out.some((l) => keyOf(l.value) === keyOf(value))) out.push({ value, ...(label && { label }), ...(invalid && { invalid }) })
  }
  const edges = (at: (from: 'min' | 'max', by: number) => CellValue | undefined, middle: () => CellValue | undefined, outside: (v: CellValue) => boolean, unit = ''): void => {
    // 範囲が狭いか刻みが大きいと、下限+1 なども範囲の外になる
    const near = (v: CellValue | undefined, label: string): void => { if (v) add(v, label, outside(v)) }
    if (method === 'boundary') {
      if (min) { add(at('min', -1), `下限-1${unit}`, true); add(at('min', 0), '下限'); near(at('min', 1), `下限+1${unit}`) }
      if (max) { near(at('max', -1), `上限-1${unit}`); add(at('max', 0), '上限'); add(at('max', 1), `上限+1${unit}`, true) }
    } else {
      add(middle(), '範囲内')
      if (min) add(at('min', -1), '範囲より小さい', true)
      if (max) add(at('max', 1), '範囲より大きい', true)
    }
  }
  switch (column.type) {
    case 'boolean': add({ k: 'boolean', v: true }); add({ k: 'boolean', v: false }); break
    case 'select': for (const o of column.options ?? []) add({ k: 'text', v: o }); break
    case 'number': {
      const digits = Math.max(...[min, max, step].map((v) => v?.split('.')[1]?.length ?? 0))
      const big = (v: string): bigint => { const [i, f = ''] = v.replace(/^-/, '').split('.'); const n = BigInt(`${i}${f.padEnd(digits, '0')}`); return v.startsWith('-') ? -n : n }
      const show = (n: bigint): CellValue => { const s = (n < 0n ? -n : n).toString().padStart(digits + 1, '0'); return { k: 'number', v: `${n < 0n ? '-' : ''}${s.slice(0, s.length - digits)}${digits > 0 ? `.${s.slice(-digits)}` : ''}` } }
      const by = big(step || '1')
      const edge = { min, max }
      edges((e, d) => show(big(edge[e]!) + BigInt(d) * by), () => (min && max ? show(big(min) + ((big(max) - big(min)) / by / 2n) * by) : min ? show(big(min) + by) : max ? show(big(max) - by) : undefined), (v) => { const n = big((v as { v: string }).v); return (!!min && n < big(min)) || (!!max && n > big(max)) })
      if (method === 'equivalence') add({ k: 'text', v: 'abc' }, '数値でない', true)
      break
    }
    case 'date': {
      const shift = (d: string, n: number): CellValue => ({ k: 'date', v: new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10) })
      const edge = { min, max }
      edges((e, d) => shift(edge[e]!, d), () => (min && max ? shift(min, Math.floor((Date.parse(max) - Date.parse(min)) / 86_400_000 / 2)) : min ? shift(min, 1) : max ? shift(max, -1) : undefined), (v) => { const d = (v as { v: string }).v; return (!!min && d < min) || (!!max && d > max) }, '日')
      break
    }
    case 'text': {
      const [lo, hi] = [min ? Number(min) : undefined, max ? Number(max) : undefined]
      const edge = { min: lo, max: hi }
      const fill = (n: number): CellValue | undefined => (n < 0 || n > 10_000 ? undefined : { k: 'text', v: 'あ'.repeat(n) })
      edges((e, d) => fill(edge[e]! + d), () => (lo !== undefined || hi !== undefined ? fill(Math.floor(((lo ?? 0) + (hi ?? lo! * 2)) / 2)) : undefined), (v) => { const n = (v as { v: string }).v.length; return (lo !== undefined && n < lo) || (hi !== undefined && n > hi) }, '文字')
      // 文字種の誤りだけを確かめられるよう、長さは範囲の中に収める
      const size = Math.min(hi ?? 10_000, Math.max(lo ?? 1, 10)) || 1
      if (kinds) for (const [kind, [label, sample]] of Object.entries(CHAR_KINDS)) {
        let v = ''
        for (const ch of [...sample.repeat(Math.ceil(size / sample.length) + 1)]) { if (v.length + ch.length > size) break; v += ch }
        if (v !== '') add({ k: 'text', v }, label, !kinds.includes(kind as CharKind))
      }
      break
    }
  }
  if (blanks) {
    add({ k: 'null' }, 'NULL', blanks === 'invalid')
    if (column.type === 'text') add({ k: 'text', v: '' }, '空文字', blanks === 'invalid')
  }
  if (column.required) add(UNSET, '未設定', true)
  return out
}
