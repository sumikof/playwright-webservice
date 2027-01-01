import { type ColumnDef, type ColumnType, type StepDef, waitChecks } from '@pws/shared'
import { useCallback, useMemo } from 'react'
import { api } from '../api'
import type { Source } from './BindingField'
import { useLoad } from '../useLoad'

export interface Operation {
  id: string; systemId: string; kind: 'scenario' | 'query'; externalId: string; summary: string; category: string | null; tags: string[]
  sideEffect: 'read' | 'write' | 'unclassified'; enabled: boolean; environments: { environmentId: string; missing: boolean }[]
}
interface Contract { inputSchema: unknown; outputSchema: unknown }
type Schema = { type?: string; format?: string; title?: string; description?: string; enum?: unknown[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema }
export interface Field { path: string; label: string; type: string; required: boolean; options?: string[]; secret: boolean; date: boolean }

/** 契約を、末端の項目の一覧にする */
function fields(schema: Schema | undefined, prefix = '', parentRequired = true): Field[] {
  return Object.entries(schema?.properties ?? {}).flatMap(([key, s]) => {
    const path = prefix ? `${prefix}.${key}` : key
    const required = parentRequired && !!schema?.required?.includes(key)
    if (s.properties) return fields(s, path, required)
    return [{
      path, label: s.title ?? s.description ?? path, type: s.type ?? '', required, ...(s.enum && { options: s.enum.map(String) }),
      secret: s.format === 'password' || /password|passwd|secret|token/i.test(key), date: s.format === 'date',
    }]
  })
}
const union = (lists: Field[][]): Field[] => [...new Map(lists.flat().map((f) => [f.path, f])).values()]
export const inputsOf = (contracts: readonly Contract[]): Field[] => union(contracts.map((c) => fields(c.inputSchema as Schema)))
/** 照会の結果は rowCount と、行の番号(0始まり)で参照する */
export const outputsOf = (kind: Operation['kind'], contracts: readonly Contract[]): Field[] =>
  kind === 'scenario'
    ? union(contracts.map((c) => fields(c.outputSchema as Schema)))
    : [
        { path: 'rowCount', label: '件数', type: 'number', required: false, secret: false, date: false },
        ...union(contracts.map((c) => fields((c.outputSchema as Schema).items))).map((f) => ({ ...f, path: `rows.0.${f.path}`, label: `1行目の${f.label}` })),
      ]

/** 明細(行の配列)と、その列 */
export interface Table { path: string; label: string; columns: Field[] }
export const tablesOf = (kind: Operation['kind'], contracts: readonly Contract[]): Table[] => {
  const columns = (pick: (s: Schema) => Schema | undefined): Field[] => union(contracts.map((c) => fields(pick(c.outputSchema as Schema)?.items)))
  if (kind === 'query') return [{ path: 'rows', label: '明細', columns: columns((s) => s) }]
  const arrays = outputsOf(kind, contracts).filter((f) => f.type === 'array')
  const dig = (path: string) => (s: Schema): Schema | undefined => path.split('.').reduce<Schema | undefined>((at, k) => at?.properties?.[k], s)
  return arrays.map((f) => ({ path: f.path, label: f.label, columns: columns(dig(f.path)) }))
}

export const columnType = (f: Field): Pick<ColumnDef, 'type' | 'options'> => {
  const type: ColumnType = f.options ? 'select' : f.date ? 'date' : f.type === 'number' || f.type === 'integer' ? 'number' : f.type === 'boolean' ? 'boolean' : 'text'
  return { type, ...(f.options && { options: f.options }) }
}

export const tableSources = (kind: Operation['kind'], contracts: readonly Contract[], at: string, group: string, prefix = ''): Source[] => tablesOf(kind, contracts).flatMap((t): Source[] => {
  const columns = t.columns.map((c) => ({ path: c.path, label: c.label, type: columnType(c).type }))
  return [{ group, path: `${at}.${t.path}`, label: `${prefix}${t.label}（すべての行）`, type: 'text', columns }, ...columns.map((c): Source => ({ group, path: `${at}.${t.path}.*.${c.path}`, label: `${prefix}${t.label}の全行の ${c.label}`, type: c.type, list: true }))]
})

export interface Catalog { operations: Operation[]; systems: { id: string; name: string }[] }
export const useCatalog = (projectId: string) => useLoad(useCallback(async (signal: AbortSignal): Promise<Catalog> => {
  const [operations, systems] = await Promise.all([
    api<{ items: Operation[] }>('GET', `/projects/${projectId}/operations`, { signal }), api<{ items: { id: string; name: string }[] }>('GET', `/projects/${projectId}/systems`, { signal }),
  ])
  return { operations: operations.items, systems: systems.items }
}, [projectId]))

export const getContracts = async (projectId: string, operationId: string, signal?: AbortSignal): Promise<Contract[]> =>
  (await api<{ items: Contract[] }>('GET', `/projects/${projectId}/operations/${operationId}/contracts`, signal ? { signal } : {})).items

export type Contracts = ReadonlyMap<string, Contract[]>
/** 手順が使う操作の契約。環境によって違うときは、項目を合わせて示す */
export function useContracts(projectId: string, steps: readonly StepDef[]): { data: Contracts | undefined; error: unknown } {
  const ids = useMemo(() => [...new Set(steps.flatMap((s) => (s.kind === 'operation' ? [s.operationId] : s.kind === 'wait' ? waitChecks(s.condition).flatMap((c) => (c.kind === 'query' && c.operationId ? [c.operationId] : [])) : [])))].sort().join(','), [steps])
  return useLoad(useCallback(async (signal: AbortSignal) => {
    const list = ids === '' ? [] : ids.split(',')
    return new Map(await Promise.all(list.map(async (id) => [id, await getContracts(projectId, id, signal)] as const)))
  }, [projectId, ids]))
}
