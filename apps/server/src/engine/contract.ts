import { createHash } from 'node:crypto'
import type { Issue } from '../service/errors.js'

export type JsonSchema = Record<string, unknown>
export interface CatalogEntry {
  kind: 'scenario' | 'query'
  externalId: string
  summary: string
  tags: string[]
  inputSchema: JsonSchema
  /** scenario は data、query は行の配列 */
  outputSchema: JsonSchema
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const dig = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isObject(o) ? o[k] : undefined), v)

/** components への参照を展開し、契約を単独で読める形にする。循環参照は打ち切る */
function inline(node: unknown, doc: unknown, budget: { left: number }, seen: readonly string[] = []): unknown {
  // 参照の組み合わせで、展開後の大きさが爆発することがある
  if (--budget.left < 0) return {}
  if (Array.isArray(node)) return node.map((n) => inline(n, doc, budget, seen))
  if (!isObject(node)) return node
  const ref = node.$ref
  if (typeof ref === 'string') {
    if (!ref.startsWith('#/') || seen.includes(ref)) return {}
    return inline(dig(doc, ...ref.slice(2).split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))), doc, budget, [...seen, ref])
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, inline(v, doc, budget, seen)]))
}

const MAX_NODES = 50_000
const JSON_BODY = ['content', 'application/json', 'schema']

/** 一覧(/scenarios・/queries)と OpenAPI(/doc)を突き合わせる。一覧にあって契約がないものは問題として返す */
export function readCatalog(
  lists: Record<'scenario' | 'query', readonly { id: string; summary: string; tags: string[] }[]>, doc: unknown,
): { entries: CatalogEntry[]; issues: Issue[] } {
  const entries: CatalogEntry[] = []
  const issues: Issue[] = []
  for (const kind of ['scenario', 'query'] as const) {
    for (const item of lists[kind]) {
      const [post, result, pick] = kind === 'scenario'
        ? [`/scenarios/${item.id}/runs`, dig(doc, 'paths', `/scenarios/${item.id}/runs/{runId}`, 'get', 'responses', '200', ...JSON_BODY), 'data']
        : [`/queries/${item.id}`, dig(doc, 'paths', `/queries/${item.id}`, 'post', 'responses', '200', ...JSON_BODY), 'rows']
      const budget = { left: MAX_NODES }
      const input = inline(dig(doc, 'paths', post, 'post', 'requestBody', ...JSON_BODY), doc, budget)
      const output = dig(inline(result, doc, budget), 'properties', pick)
      if (budget.left < 0) {
        issues.push({ path: `${kind}:${item.id}`, message: '入出力の定義が大きすぎます' })
        continue
      }
      if (!isObject(input) || !isObject(output)) {
        issues.push({ path: `${kind}:${item.id}`, message: '入出力の定義が /doc に見つかりません' })
        continue
      }
      entries.push({ kind, externalId: item.id, summary: item.summary, tags: item.tags, inputSchema: input, outputSchema: output })
    }
  }
  return { entries, issues }
}

/** キーの順序によらず同じ文字列にする */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isObject(value)) {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}
export const contentHash = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex')

export interface ContractChange {
  side: 'input' | 'output'
  path: string
  before: string | null
  after: string | null
}

function describe(schema: JsonSchema, required: boolean): string {
  const { type, enum: options, nullable, properties: _p, items: _i, required: _r, description: _d, ...rest } = schema
  const limits = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
  return [typeof type === 'string' ? type : '任意の型', ...(Array.isArray(options) ? [options.join('|')] : []), ...(nullable ? ['null可'] : []), ...(required ? ['必須'] : []), ...limits].join(' ')
}

/** 契約を「項目のパス → 型の説明」に平らにする */
export function flattenSchema(schema: unknown, path = '', required = false, out = new Map<string, string>()): Map<string, string> {
  if (!isObject(schema)) return out
  if (path !== '') out.set(path, describe(schema, required))
  if (isObject(schema.properties)) {
    const req = Array.isArray(schema.required) ? schema.required : []
    for (const [k, v] of Object.entries(schema.properties)) flattenSchema(v, path === '' ? k : `${path}.${k}`, req.includes(k), out)
  }
  if (isObject(schema.items)) flattenSchema(schema.items, `${path}[]`, false, out)
  return out
}

type Contract = { inputSchema: unknown; outputSchema: unknown }
export function diffContract(before: Contract, after: Contract): ContractChange[] {
  return (['input', 'output'] as const).flatMap((side) => {
    const [a, b] = [flattenSchema(before[`${side}Schema`]), flattenSchema(after[`${side}Schema`])]
    return [...new Set([...a.keys(), ...b.keys()])]
      .filter((path) => a.get(path) !== b.get(path))
      .map((path) => ({ side, path, before: a.get(path) ?? null, after: b.get(path) ?? null }))
  })
}
