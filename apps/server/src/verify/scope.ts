import type { Binding, Calendar, CellValue, ColumnDef, Definition, Values } from '@pws/shared'
import { calculate } from './calc.js'

/** 参照を解決した値。json は配列・オブジェクト */
export type Value = Exclude<CellValue, { k: 'ref' }> | { k: 'json'; v: unknown }
export type Resolved =
  /** secret は、登録した秘密値そのもの。機密の列と違い、設計者にも値を見せない */
  | { state: 'ok'; value: Value; sensitive: boolean; secret?: boolean }
  /** 参照先がない */
  | { state: 'missing'; message: string }
  /** 前の工程が終わるまで決まらない */
  | { state: 'deferred' }

export type SharedAsset = { columns: Omit<ColumnDef, 'role'>[]; rows: Record<string, Values> }
export type EnvEntry = { value: CellValue } | { secretId: string }

/** 1回の試行で参照できる値 */
export interface Scope {
  columns: readonly ColumnDef[]
  values: Values
  shared: Readonly<Record<string, SharedAsset>>
  env: Readonly<Record<string, EnvEntry>>
  /** 復号した秘密値。未復号の間は、参照できることだけを確かめる */
  secrets?: ReadonlyMap<string, string> | undefined
  /** 組み込みの値と set_variable の値。undefined は実行前で未定 */
  run?: Readonly<Record<string, { value: Value; sensitive: boolean }>> | undefined
  /** D0 から順に並べた業務日付。undefined は実行前で未定 */
  days?: readonly string[] | undefined
  /** 工程の出力。undefined は実行前で未定 */
  outputs?: Readonly<Record<string, unknown>> | undefined
  /** 環境の営業日カレンダー。undefined は実行前で未定、null は設定なし */
  calendar?: Calendar | null | undefined
}

const DAY = /^\d{1,3}$/
const own = <T>(o: Readonly<Record<string, T>>, k: string): T | undefined => (Object.hasOwn(o, k) ? o[k] : undefined)
const missing = (message: string): Resolved => ({ state: 'missing', message })

export function fromJson(v: unknown): Value {
  if (v === null) return { k: 'null' }
  if (typeof v === 'string') return { k: 'text', v }
  if (typeof v === 'number') return { k: 'number', v: String(v) }
  if (typeof v === 'boolean') return { k: 'boolean', v }
  return { k: 'json', v }
}

/** a.b.0.c の順にたどる。途中が NULL なら NULL とみなさず、項目がないものとする */
export function digJson(root: unknown, path: readonly string[]): { found: boolean; value?: unknown } {
  let at = root
  for (const p of path) {
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, p)) return { found: false }
    at = (at as Record<string, unknown>)[p]
  }
  return at === undefined ? { found: false } : { found: true, value: at }
}

export function resolvePath(path: string, scope: Scope, depth = 0): Resolved {
  const [head, ...rest] = path.split('.')
  const cell = (value: CellValue, sensitive: boolean): Resolved => {
    if (value.k !== 'ref') return { state: 'ok', value, sensitive }
    // セルから参照できるのは共通データ・環境・実行だけ。互いに参照し合う共通データは打ち切る
    if (!/^(shared|env|run|day)\./.test(value.path)) return missing(`${value.path} はセルから参照できません（使えるのは shared・env・run・day）`)
    if (depth >= 5) return missing(`参照が循環しているか、深すぎます（${value.path}）`)
    const r = resolvePath(value.path, scope, depth + 1)
    return r.state === 'ok' ? { ...r, sensitive: r.sensitive || sensitive } : r
  }
  const [first = '', second = '', third = ''] = rest
  switch (head) {
    case 'input':
    case 'expected': {
      const column = scope.columns.find((c) => c.key === first)
      if (!column || rest.length !== 1) return missing(`列 ${rest.join('.')} がありません`)
      return cell(own(scope.values, first) ?? { k: 'unset' }, column.sensitive)
    }
    case 'shared': {
      const set = own(scope.shared, first)
      if (!set) return missing(`共通データ ${first} がありません`)
      const column = set.columns.find((c) => c.key === third)
      if (!column || rest.length !== 3) return missing(`共通データ ${first} に列 ${rest.slice(2).join('.')} がありません`)
      const row = own(set.rows, second)
      if (!row) return missing(`共通データ ${first} に、この環境で使える行 ${second} がありません`)
      return cell(own(row, third) ?? { k: 'unset' }, column.sensitive)
    }
    case 'env': {
      const entry = own(scope.env, rest.join('.'))
      if (!entry) return missing(`環境別の値 ${rest.join('.')} がこの環境にありません`)
      if ('value' in entry) return cell(entry.value, false)
      const secret = scope.secrets?.get(entry.secretId)
      // 実行時に復号していない秘密値を、空文字として送らない
      if (scope.secrets && secret === undefined) return missing(`環境別の値 ${rest.join('.')} の秘密値を用意できませんでした`)
      return { state: 'ok', value: { k: 'text', v: secret ?? '' }, sensitive: true, secret: true }
    }
    case 'run': {
      if (!scope.run) return { state: 'deferred' }
      const v = own(scope.run, rest.join('.'))
      return v ? { state: 'ok', ...v } : missing(`実行時の値 ${rest.join('.')} がありません`)
    }
    case 'day': {
      if (!DAY.test(rest.join('.'))) return missing('業務日付は day.0、day.1 の形で指定してください')
      if (!scope.days) return { state: 'deferred' }
      const day = scope.days[Number(first)]
      return day ? { state: 'ok', value: { k: 'date', v: day }, sensitive: false } : missing(`D${first} の業務日付が決まっていません`)
    }
    case 'steps': {
      if (!scope.outputs) return { state: 'deferred' }
      const output = own(scope.outputs, first)
      const star = rest.indexOf('*')
      const found = output === undefined ? { found: false } : digJson(output, star < 0 ? rest.slice(1) : rest.slice(1, star))
      if (Array.isArray(found.value)) {
        // 一部だけの明細で、合格と判定しない
        if ((output as { truncated?: unknown }).truncated === true) return missing(`工程 ${first} の結果は件数が多く、一部だけを保存しています。その工程の中で検証してください`)
        if (star >= 0) {
          const column = found.value.map((row) => digJson(row, rest.slice(star + 1)))
          const gap = column.findIndex((c) => !c.found)
          return gap < 0 ? { state: 'ok', value: fromJson(column.map((c) => c.value)), sensitive: false } : missing(`工程 ${first} の明細の${gap + 1}行目に ${rest.slice(star + 1).join('.')} がありません`)
        }
      } else if (star >= 0) return missing(`工程 ${first} の出力の ${rest.slice(1, star).join('.')} は明細ではありません`)
      return found.found ? { state: 'ok', value: fromJson(found.value), sensitive: false } : missing(`工程 ${first} の出力に ${rest.slice(1).join('.')} がありません`)
    }
    default:
      return missing(`${path} は参照できません`)
  }
}

/** 明細の期待に使う、共通データの行 */
export function sharedRows(path: string, scope: Scope): { columns: SharedAsset['columns']; rows: Record<string, { value: Value; sensitive: boolean }>[] } | string {
  const code = path.slice('shared.'.length)
  const set = own(scope.shared, code)
  if (!set) return `共通データ ${code} がありません`
  const rows: Record<string, { value: Value; sensitive: boolean }>[] = []
  for (const key of Object.keys(set.rows)) {
    const row: Record<string, { value: Value; sensitive: boolean }> = {}
    for (const c of set.columns) {
      const r = resolvePath(`shared.${code}.${key}.${c.key}`, scope)
      if (r.state !== 'ok') return r.state === 'missing' ? r.message : `共通データ ${code} の値が、まだ決まりません`
      if (r.secret) return '秘密値は検証に使えません。操作の入力にだけ使えます'
      row[c.key] = r
    }
    rows.push(row)
  }
  return { columns: set.columns, rows }
}

export function resolveBinding(b: Binding, scope: Scope): Resolved {
  const r = resolve(b, scope)
  return b.sensitive && r.state === 'ok' ? { ...r, sensitive: true } : r
}
const resolve = (b: Binding, scope: Scope): Resolved =>
  b.from === 'calc' ? calculate(b, (a) => resolveBinding(a, scope), scope.calendar) : b.from === 'ref' ? resolvePath(b.path, scope) : b.value.k === 'ref' ? resolvePath(b.value.path, scope) : { state: 'ok', value: b.value, sensitive: false }

/** 手順や値が使う共通データと環境別の値。その中の参照も、最後までたどる */
export function referencedAssets(roots: readonly unknown[], { shared, env }: Pick<Scope, 'shared' | 'env'>): { shared: Set<string>; env: Set<string> } {
  const seen = { shared: new Set<string>(), env: new Set<string>() }
  const scan = (data: unknown): void => {
    for (const [, head, rest] of JSON.stringify(data).matchAll(/"path":"(shared|env)\.([^"]+)"/g)) {
      const key = head === 'env' ? rest! : rest!.split('.')[0]!
      const [found, target] = head === 'env' ? [seen.env, own(env, key)] : [seen.shared, own(shared, key)]
      if (!target || found.has(key)) continue
      found.add(key)
      scan(target)
    }
  }
  for (const r of roots) scan(r)
  return seen
}

/** 参照の書式と、参照先の工程・列が定義にあるかを調べる。共通データと環境は環境ごとに違うため、実行前検査で調べる */
export function checkReference(path: string, def: Definition, steps: ReadonlySet<string>, variables: ReadonlySet<string>): string | undefined {
  const [head, name = '', ...rest] = path.split('.')
  if (head === 'input' || head === 'expected') return def.columns.some((c) => c.key === name) && rest.length === 0 ? undefined : `列 ${name} がありません`
  if (head === 'steps') return steps.has(name) ? (rest.length > 0 ? undefined : '出力の項目を選んでください') : `工程 ${name} は、この工程より前にありません`
  if (head === 'run') return variables.has(name) && rest.length === 0 ? undefined : `変数 ${name} は、この工程より前で設定されていません`
  if (head === 'day') return DAY.test([name, ...rest].join('.')) ? undefined : '業務日付は day.0、day.1 の形で指定してください'
  if (head === 'shared') return rest.length === 2 && name ? undefined : '共通データは shared.コード.行.列 の形で指定してください'
  if (head === 'env') return name ? undefined : '環境別の値を選んでください'
  return `${path} は参照できません`
}
