import { type CellValue, cellEquals, type ColumnDef, CSV_MASK, CsvError, exportCell, importCell, parseCsv, ruleOf, toCsv, UNSET, type Values } from '@pws/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { testCase, testSpec } from '../db/schema/index.js'
import { type CaseView, requireSpec } from './cases.js'
import { audit, type Ctx, type Queryable, requireRole } from './context.js'
import { AppError, type Issue, notFound } from './errors.js'
import { getSpec } from './specs.js'

const PLAIN = { type: 'text', plain: true } as const
const FIELDS = [['code', 'ケースID', 200], ['name', '名称', 2000], ['tags', 'タグ', 5000], ['note', '備考', 20_000]] as const
type Field = (typeof FIELDS)[number][0]
/** 行を見分けるための列。利用者は書き換えない */
const [ID, VERSION] = ['_id', '_version']
export const MAX_CSV_ROWS = 20_000
const MAX_CSV_COLUMNS = 1000

export type CsvFields = { code?: string; name?: string; note?: string; tags?: string[]; values: Values }
export interface CsvPlan {
  rows: number
  unchanged: number
  creates: (CsvFields & { line: number })[]
  /** 変わる項目だけ。stale は、出力した後に他の変更があった行 */
  updates: (CsvFields & { line: number; id: string; version: number; stale: boolean })[]
  /** 読み取れなかった値の数。元の文字のまま取り込む */
  invalid: number
  notes: string[]
}

const header = (title: string, key: string): string => exportCell({ k: 'text', v: `${title.replace(/\s+/g, ' ')} [${key}]` }, PLAIN)
const splitTags = (s: string): string[] => s.split(/[,、]/).map((t) => t.trim()).filter((t) => t !== '')
const all = (db: Queryable, specId: string) => db
  .select({ id: testCase.id, version: testCase.version, code: testCase.code, name: testCase.name, note: testCase.note, tags: testCase.tags, values: testCase.values })
  .from(testCase).where(and(eq(testCase.specId, specId), isNull(testCase.deletedAt))).orderBy(testCase.position, testCase.id)

/** 値そのものを伏せる。未設定・NULL・参照は機密を含まないため、そのまま出す */
const hidden = (c: ColumnDef, v: CellValue): boolean => c.sensitive && !['unset', 'null', 'ref'].includes(v.k)

export async function exportCases(ctx: Ctx, projectId: string, specId: string): Promise<{ name: string; csv: string }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'viewer')
  await requireSpec(ctx.db, projectId, specId)
  const spec = await getSpec(ctx, projectId, specId)
  const cases = await all(ctx.db, specId)
  const [code, name, ...rest] = FIELDS
  const plain = (s: string): string => exportCell({ k: 'text', v: s }, PLAIN)
  const field = (c: CaseView, f: Field): string => (f === 'tags' ? plain(c.tags.join(', ')) : plain(c[f]))
  const csv = toCsv([
    [...[code, name].map(([k, t]) => header(t, k)), ...spec.columns.map((c) => header(c.title, c.key)), ...rest.map(([k, t]) => header(t, k)), header('変更不可', ID), header('変更不可', VERSION)],
    ...cases.map((c) => [
      field(c, 'code'), field(c, 'name'),
      ...spec.columns.map((d) => { const v = c.values[d.key] ?? UNSET; return hidden(d, v) ? CSV_MASK : exportCell(v, ruleOf(d)) }),
      ...rest.map(([k]) => field(c, k)), c.id, String(c.version),
    ]),
  ])
  await audit(ctx.db, ctx.actor, { action: 'case.export', projectId, targetType: 'spec', targetId: specId, detail: { format: 'csv', count: cases.length } })
  return { name: `${spec.code}.csv`, csv }
}

/** 取り込むと何が変わるかを計算する。保存はしない */
export async function planImport(ctx: Ctx, projectId: string, specId: string, csv: string): Promise<CsvPlan> {
  await requireRole(ctx.db, ctx.actor, projectId, 'designer')
  const [spec] = await ctx.db.select({ archivedAt: testSpec.archivedAt }).from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, specId)))
  if (!spec) throw notFound()
  if (spec.archivedAt) throw new AppError('INVALID_STATE', '保管済みのテスト仕様は変更できません')
  const { columns } = await getSpec(ctx, projectId, specId)
  return planCsv(csv, columns, await all(ctx.db, specId))
}

export function planCsv(csv: string, columns: readonly ColumnDef[], cases: readonly CaseView[]): CsvPlan {
  const reject = (message: string, issues: Issue[] = []): never => { throw new AppError('VALIDATION_FAILED', message, { issues: issues.slice(0, 100) }) }
  let table: string[][]
  try {
    table = parseCsv(csv)
  } catch (err) {
    if (err instanceof CsvError) return reject(err.message)
    throw err
  }
  const [first = [], ...lines] = table
  const heads = first.map((h) => h.replace(/^'/, ''))
  if (heads.length > MAX_CSV_COLUMNS) reject(`列が多すぎます（${MAX_CSV_COLUMNS}列まで）`)
  if (lines.length > MAX_CSV_ROWS) reject(`一度に取り込めるのは${MAX_CSV_ROWS.toLocaleString()}行までです`)

  // 見出しは「題名 [参照名]」。題名だけでも、1つに決まれば受け付ける
  const known: { key: string; title: string }[] = [...FIELDS.map(([key, title]) => ({ key, title })), ...columns, { key: ID, title: '' }, { key: VERSION, title: '' }]
  const notes: string[] = []
  const keys = heads.map((h) => {
    const inner = /\[([^[\]]+)\]\s*$/.exec(h)?.[1]
    const byTitle = known.filter((c) => c.title !== '' && c.title === h.trim())
    return known.find((c) => c.key === inner)?.key ?? (byTitle.length === 1 ? byTitle[0]!.key : known.find((c) => c.key === h.trim())?.key)
  })
  const twice = keys.filter((k, i) => k && keys.indexOf(k) !== i)
  if (twice.length > 0) reject(`同じ列が複数あります: ${[...new Set(twice)].join('、')}`)
  if (!keys.some((k) => k && k !== ID && k !== VERSION)) reject('1行目に、列の見出しがありません。CSV出力したファイルの1行目を残してください')
  const ignored = heads.filter((h, i) => !keys[i] && h.trim() !== '')
  if (ignored.length > 0) notes.push(`定義にない列は取り込みません: ${ignored.join('、')}`)

  const index = new Map(keys.flatMap((k, i) => (k ? [[k, i] as const] : [])))
  const byId = new Map(cases.map((c) => [c.id, c]))
  const byCode = new Map(cases.filter((c) => c.code).map((c) => [c.code, c]))
  const defs = new Map(columns.map((c) => [c.key, c]))
  const issues: Issue[] = []
  const plan: CsvPlan = { rows: 0, unchanged: 0, creates: [], updates: [], invalid: 0, notes }
  const finalCodes = new Map(cases.map((c) => [c.id, c.code]))
  const lineOf = new Map<string, number>()
  let [unknownIds, masked] = [0, 0]

  lines.forEach((cells, i) => {
    const line = i + 2
    // 表計算ソフトは、消した行をコンマだけの行として残すことがある
    if (cells.every((s) => s.trim() === '')) return
    plan.rows++
    const issue = (message: string): void => { issues.push({ path: `${line}行目`, message }) }
    if (cells.slice(heads.length).some((s) => s !== '')) return issue('見出しより多くの値があります')
    const at = (key: string): string | undefined => { const n = index.get(key); return n === undefined ? undefined : cells[n] ?? '' }
    const [id, version] = [at(ID)?.trim() ?? '', at(VERSION)?.trim() ?? '']

    const fields: CsvFields = { values: {} }
    for (const [key, title, max] of FIELDS) {
      const raw = at(key)
      if (raw === undefined) continue
      const v = importCell(raw, PLAIN)
      const s = v.k === 'text' ? v.v : ''
      if (s.length > max) issue(`${title}が長すぎます（${max.toLocaleString()}文字まで）`)
      if (key === 'tags') {
        fields.tags = splitTags(s)
        if (fields.tags.length > 50 || fields.tags.some((t) => t.length > 100)) issue('タグは50個まで、1つ100文字までです')
      } else fields[key] = key === 'code' ? s.trim() : s
    }
    const current = byId.get(id) ?? (fields.code ? byCode.get(fields.code) : undefined)
    if (id && !byId.has(id)) unknownIds++
    for (const [key, def] of defs) {
      const raw = at(key)
      if (raw === undefined) continue
      // 伏せた印は、機密を外した後に取り込んでも値とみなさない
      if (raw === CSV_MASK) { if (!current) masked++; continue }
      // 編集していないセルは、今の値のままにする。入力エラーの「1E5」が、正しい文字の値に変わるのを防ぐ
      const now = current && (current.values[key] ?? UNSET)
      fields.values[key] = now && raw === exportCell(now, ruleOf(def)) ? now : importCell(raw, ruleOf(def))
    }

    if (!current) {
      plan.creates.push({ line, ...fields, values: Object.fromEntries(Object.entries(fields.values).filter(([, v]) => v.k !== 'unset')) })
      finalCodes.set(`+${line}`, fields.code ?? '')
      lineOf.set(`+${line}`, line)
    } else if (lineOf.has(current.id)) return issue(`${lineOf.get(current.id)}行目と同じケースです。複写した行を追加するときは、末尾の「変更不可」の列を空にし、ケースIDを変えてください`)
    else {
      lineOf.set(current.id, line)
      const changed: CsvFields = { values: Object.fromEntries(Object.entries(fields.values).filter(([k, v]) => !cellEquals(v, current.values[k] ?? UNSET))) }
      for (const f of ['code', 'name', 'note'] as const) if (fields[f] !== undefined && fields[f] !== current[f]) changed[f] = fields[f]
      if (fields.tags && fields.tags.join('\n') !== splitTags(current.tags.join(',')).join('\n')) changed.tags = fields.tags
      if (changed.code !== undefined) finalCodes.set(current.id, changed.code)
      if (Object.keys(changed).length === 1 && Object.keys(changed.values).length === 0) { plan.unchanged++; return }
      plan.updates.push({ line, id: current.id, version: current.version, stale: byId.has(id) && version !== '' && version !== String(current.version), ...changed })
    }
  })
  const owners = Map.groupBy([...finalCodes].filter(([, c]) => c !== ''), ([, c]) => c)
  for (const [code, list] of owners) {
    if (list.length < 2) continue
    for (const [key] of list) if (lineOf.has(key)) issues.push({ path: `${lineOf.get(key)}行目`, message: `ケースID ${code} が重複しています` })
  }
  if (issues.length > 0) reject(`取り込めない行が${issues.length.toLocaleString()}件あります。何も変更していません`, issues)
  for (const r of [...plan.creates, ...plan.updates]) plan.invalid += Object.values(r.values).filter((v) => v.k === 'invalid').length
  if (unknownIds > 0) notes.push(`このテスト仕様にない行が${unknownIds.toLocaleString()}件あります（別の仕様から出力したか、削除された行）。ケースIDが同じなら変更、なければ追加として扱います`)
  if (masked > 0) notes.push(`追加する行の機密の値${masked.toLocaleString()}件は伏せられているため、未設定になります`)
  return plan
}
