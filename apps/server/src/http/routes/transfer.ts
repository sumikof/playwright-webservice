import { createRoute, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { requireRole } from '../../service/context.js'
import { AppError, type Issue } from '../../service/errors.js'
import { type Bundle, bundleSchema, SECTIONS } from '../../service/transfer/bundle.js'
import { openEvidenceZip, summarizeEvidence } from '../../service/transfer/evidence.js'
import { exportBundle, type ExportRequest } from '../../service/transfer/export.js'
import { applyImport, previewImport } from '../../service/transfer/import.js'
import { planReport } from '../../service/transfer/report.js'
import { fromSheets, toSheets } from '../../service/transfer/workbook.js'
import { readWorkbook, WorkbookError } from '../../xlsx/read.js'
import { writeWorkbook } from '../../xlsx/write.js'
import { type App, ctxOf, type Env, ok, projectParam, timestamp, uuid } from '../kit.js'

const P = '/api/v1/projects/{pid}'
export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const attachment = (name: string, type: string): Record<string, string> => ({ 'content-type': type, 'cache-control': 'private, no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` })

const summary = z.object({
  counts: z.array(z.object({ kind: z.string(), create: z.number(), update: z.number(), unchanged: z.number() })),
  changes: z.array(z.object({ kind: z.string(), action: z.enum(['create', 'update']), code: z.string(), name: z.string(), at: z.string().optional(), stale: z.boolean().optional().openapi({ description: '出力した後に、他の変更があった' }), fields: z.array(z.object({ label: z.string(), before: z.string(), after: z.string() })) })),
  more: z.number().openapi({ description: '一覧に含めていない変更の数' }), notes: z.array(z.string()), stale: z.number(),
}).openapi('ImportSummary')

/** 検査の誤りに、ファイルの中の場所を付ける */
function locate(raw: unknown, path: readonly PropertyKey[]): string {
  let [at, name, v]: [string, string, unknown] = ['', '', raw]
  for (const k of path) {
    v = (v as Record<PropertyKey, unknown> | undefined)?.[k]
    if (typeof v !== 'object' || v === null) continue
    const o = v as { at?: unknown; code?: unknown }
    if (typeof o.at === 'string') at = o.at
    if (typeof o.code === 'string' && o.code) name = o.code
  }
  return at || [name, path.join('.')].filter((x) => x !== '').join(' ')
}
function parseBundle(raw: unknown): Bundle {
  const r = bundleSchema.safeParse(raw)
  if (r.success) return r.data
  const issues: Issue[] = r.error.issues.map((i) => ({ path: locate(raw, i.path), message: i.message }))
  throw new AppError('VALIDATION_FAILED', `取り込めない箇所が${issues.length.toLocaleString()}件あります。何も変更していません`, { issues: issues.slice(0, 100) })
}

async function exported(c: Context<Env>, pid: string, { format, ...request }: { format: 'xlsx' | 'json' } & ExportRequest): Promise<Response> {
  const { bundle, code } = await exportBundle(ctxOf(c), pid, request)
  const name = `${code}_資産_${new Date().toISOString().slice(0, 10)}.${format}`
  if (format === 'json') return c.body(JSON.stringify(bundle, null, 1), 200, attachment(name, 'application/json; charset=utf-8'))
  return c.body(writeWorkbook(toSheets(bundle)), 200, attachment(name, XLSX))
}

export function transferRoutes(app: App): void {
  app.openapi(createRoute({
    method: 'get', path: `${P}/export`, summary: '資産の出力。機密の列の値は伏せる',
    request: { params: projectParam, query: z.object({ format: z.enum(['xlsx', 'json']).default('xlsx'), sections: z.string().default(SECTIONS.join(',')).transform((s) => s.split(',')).pipe(z.array(z.enum(SECTIONS)).min(1)).openapi({ type: 'string', description: `コンマ区切り: ${SECTIONS.join(', ')}` }), specIds: z.string().transform((s) => s.split(',')).pipe(z.array(uuid).max(1000)).optional().openapi({ type: 'string', description: '仕様とケースを絞る' }) }) },
    responses: { 200: { description: 'ファイル', content: { [XLSX]: { schema: z.any() }, 'application/json': { schema: z.any() } } } },
  }), async (c) => await exported(c, c.req.valid('param').pid, c.req.valid('query')) as never)
  app.openapi(createRoute({
    method: 'post', path: `${P}/export`, summary: '資産の出力。仕様を多く選ぶときは、URLに入りきらないため、本文で指定する',
    request: { params: projectParam, body: { required: true, content: { 'application/json': { schema: z.object({ format: z.enum(['xlsx', 'json']).default('xlsx'), sections: z.array(z.enum(SECTIONS)).min(1).default([...SECTIONS]), specIds: z.array(uuid).max(5000).optional() }) } } } },
    responses: { 200: { description: 'ファイル', content: { [XLSX]: { schema: z.any() }, 'application/json': { schema: z.any() } } } },
  }), async (c) => await exported(c, c.req.valid('param').pid, c.req.valid('json')) as never)

  app.openapi(createRoute({
    method: 'post', path: `${P}/imports`, summary: '取り込むと変わる内容を調べる。反映はしない。Excel（xlsx）か、出力した JSON を本文に入れる',
    request: { params: projectParam, body: { required: true, content: { [XLSX]: { schema: z.any() }, 'application/json': { schema: z.any() } } } },
    responses: ok(z.object({ id: uuid, expiresAt: timestamp, summary })),
  }), async (c) => {
    const { pid } = c.req.valid('param')
    // 本文の読み取りと解析は重いため、取り込めない人には行わない
    const { db, actor } = ctxOf(c)
    await requireRole(db, actor, pid, 'designer')
    if (c.req.header('content-type')?.startsWith('application/json')) {
      const raw: unknown = await c.req.json().catch(() => { throw new AppError('VALIDATION_FAILED', 'JSON として読み取れません') })
      return c.json(await previewImport(ctxOf(c), pid, 'json', parseBundle(raw), []), 200)
    }
    const sheets = await readWorkbook(new Uint8Array(await c.req.arrayBuffer())).catch((err: unknown) => { throw err instanceof WorkbookError ? new AppError('VALIDATION_FAILED', err.message) : err })
    const { raw, notes } = fromSheets(sheets)
    return c.json(await previewImport(ctxOf(c), pid, 'xlsx', parseBundle(raw), notes), 200)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/imports/{id}/apply`, summary: '確かめた取込を反映する。確かめた後に資産が変わっていれば、何も反映しない', request: { params: projectParam.extend({ id: uuid }) }, responses: ok(z.object({ summary })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await applyImport(ctxOf(c), pid, id), 200)
  })

  app.openapi(createRoute({ method: 'get', path: `${P}/plans/{id}/report`, summary: '計画の結果報告書（Excel）。結果・進捗・網羅性・失敗の原因・再テスト・証跡の一覧', request: { params: projectParam.extend({ id: uuid }) }, responses: { 200: { description: 'ファイル', content: { [XLSX]: { schema: z.any() } } } } }), async (c) => {
    const { pid, id } = c.req.valid('param')
    const { name, bytes } = await planReport(ctxOf(c), pid, id)
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, attachment(name, XLSX)) as never
  })
  const flag = z.enum(['true', 'false']).default('false').transform((v) => v === 'true')
  const evidence = { params: projectParam.extend({ id: uuid }), query: z.object({ all: flag.openapi({ description: '最新でない試行も含める' }), failed: flag.openapi({ description: '不合格・エラーだけ' }), restricted: flag, specId: uuid.optional() }) }
  app.openapi(createRoute({ method: 'get', path: `${P}/plans/{id}/evidence/summary`, summary: '証跡のZIPに入る件数と大きさ。problem は出力できない理由', request: evidence, responses: ok(z.object({ files: z.number(), bytes: z.number(), problem: z.string().nullable() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await summarizeEvidence(ctxOf(c), pid, id, c.req.valid('query')), 200)
  })
  app.openapi(createRoute({
    method: 'get', path: `${P}/plans/{id}/evidence`, summary: '計画の証跡を1つのZIPにまとめる。restricted（Traceなど）は設計者以上', request: evidence,
    responses: { 200: { description: 'ファイル', content: { 'application/zip': { schema: z.any() } } } },
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    const { name, body } = await openEvidenceZip(ctxOf(c), pid, id, c.req.valid('query'))
    return c.body(body, 200, attachment(name, 'application/zip')) as never
  })
}
