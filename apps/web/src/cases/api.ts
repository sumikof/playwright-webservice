import { type AttemptStatus, type CellValue, type ColumnDef, type Definition, type FailureCause, ruleOf, UNSET, type Values, type Verdict } from '@pws/shared'
import { api } from '../api'
import type { Pending } from '../table/store'
import type { TableColumn } from '../table/TableEditor'

export interface Folder { id: string; parentId: string | null; name: string; version: number }
export interface SpecSummary { id: string; folderId: string | null; code: string; name: string; tags: string[]; caseCount: number; version: number }
export interface Spec extends Definition { id: string; kind: string; folderId: string | null; code: string; name: string; version: number }
export interface CaseState { id: string; latest: Verdict; first: Verdict; attempts: number; running: boolean; status: AttemptStatus | null; stale: boolean; executedAt: string | null; executionId: string | null; attemptId: string | null; environment: string | null; /** latest が手動判定によるもの */ manual: boolean; cause: FailureCause | null; ticketId: string | null }
export interface Case { id: string; version: number; code: string; name: string; note: string; tags: string[]; values: Values }

export const NO_RESULT: Omit<CaseState, 'id'> = { latest: 'PENDING', first: 'PENDING', attempts: 0, running: false, status: null, stale: false, executedAt: null, executionId: null, attemptId: null, environment: null, manual: false, cause: null, ticketId: null }

const plain = { type: 'text', plain: true } as const
/** どの仕様にもある列。値はケースの項目として保存する */
const FIELDS = [['code', 'ケースID', 100], ['name', '名称', 200], ['note', '備考', 200], ['tags', 'タグ', 120]] as const
const field = (key: (typeof FIELDS)[number][0]): TableColumn<Omit<CaseState, 'id'>> => {
  const [, title, width] = FIELDS.find((f) => f[0] === key)!
  return { key, title, width, rule: plain, ...(key === 'code' && { frozen: true }) }
}

export const caseColumns = (columns: readonly ColumnDef[], results: TableColumn<Omit<CaseState, 'id'>>[]): TableColumn<Omit<CaseState, 'id'>>[] => [
  field('code'), ...results, field('name'),
  ...columns.map((c) => ({
    key: c.key, title: c.title, rule: ruleOf(c), width: c.type === 'text' ? 130 : c.type === 'boolean' ? 72 : 92, tone: c.role === 'attribute' ? undefined : c.role,
  })),
  field('tags'), field('note'),
]

const text = (v: string): CellValue => (v === '' ? UNSET : { k: 'text', v })
export const toCells = (c: Case): Record<string, CellValue> => ({ ...c.values, code: text(c.code), name: text(c.name), note: text(c.note), tags: text(c.tags.join(', ')) })

function fromCells(cells: Readonly<Record<string, CellValue>>): Partial<Pick<Case, 'code' | 'name' | 'note' | 'tags'>> & { values: Values } {
  const { code, name, note, tags, ...values } = cells
  const str = (v: CellValue): string => (v.k === 'text' ? v.v : '')
  return {
    values, ...(code && { code: str(code).trim() }), ...(name && { name: str(name) }), ...(note && { note: str(note) }),
    ...(tags && { tags: str(tags).split(/[,、]/).map((s) => s.trim()).filter((s) => s !== '') }),
  }
}

export const saveCases = async (base: string, p: Pending, key: string, origins: ReadonlyMap<string, string> = new Map()): Promise<Record<string, number>> =>
  (await api<{ versions: Record<string, number> }>('POST', `${base}/cases/batchUpdate`, {
    headers: { 'idempotency-key': key },
    body: {
      creates: p.creates.map(({ cells, ...c }) => ({ ...c, ...fromCells(cells), ...(origins.has(c.id) && { generationId: origins.get(c.id) }) })), updates: p.updates.map(({ cells, ...u }) => ({ ...u, ...fromCells(cells) })), deletes: p.deletes,
    },
  })).versions

export const queryStates = async (base: string, signal?: AbortSignal): Promise<CaseState[]> =>
  (await api<{ items: CaseState[] }>('POST', `${base}/cases/query`, { body: {}, ...(signal && { signal }) })).items
export const getCases = async (base: string, ids: string[], signal: AbortSignal): Promise<Case[]> =>
  (await api<{ items: Case[] }>('POST', `${base}/cases/batchGet`, { body: { ids }, signal })).items
