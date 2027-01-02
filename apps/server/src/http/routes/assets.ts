import { createRoute, z } from '@hono/zod-openapi'
import { failureCause } from '../../db/schema/index.js'
import { checkSpec } from '../../service/preflight.js'
import { exportCases, planImport } from '../../service/case-csv.js'
import * as cases from '../../service/cases.js'
import * as restore from '../../service/restore.js'
import * as shared from '../../service/shared-data.js'
import * as specs from '../../service/specs.js'
import { type App, body, ctxOf, idempotencyKey, ifMatch, listOf, name, noContent, ok, projectParam, timestamp, uuid, versionOf } from '../kit.js'
import { caseText, code, definition, key, sharedColumn, values } from '../schemas.js'

const P = '/api/v1/projects/{pid}'
const kind = z.enum(['integration', 'scenario', 'procedure'])
const verdict = z.enum(['PASS', 'FAIL', 'ERROR', 'SKIP', 'PENDING', 'REVIEW'])
const kindQuery = z.object({ kind })
const param = projectParam.extend({ id: uuid })

const folder = z.object({ id: uuid, parentId: uuid.nullable(), name: z.string(), version: z.number() }).openapi('Folder')
const specSummary = z.object({ id: uuid, folderId: uuid.nullable(), code: z.string(), name: z.string(), tags: z.array(z.string()), version: z.number() })

const finding = z.object({ level: z.enum(['error', 'warning']), at: z.string(), message: z.string() })
const spec = specSummary.extend({ kind: z.enum(['integration', 'scenario', 'procedure']), description: z.string(), archived: z.boolean(), ...definition.shape }).openapi('Spec')

const caseState = z
  .object({ id: uuid, latest: verdict, first: verdict, attempts: z.number(), running: z.boolean(), status: z.string().nullable(), stale: z.boolean(), executedAt: z.string().nullable(), executionId: uuid.nullable(), attemptId: uuid.nullable(), environment: z.string().nullable().openapi({ description: '最新結果の環境' }), manual: z.boolean().openapi({ description: 'latest が手動判定によるもの' }), cause: z.enum(failureCause.enumValues).nullable(), ticketId: z.string().nullable() })
  .openapi('CaseState')
const caseView = z.object({ id: uuid, version: z.number(), ...caseText, values }).openapi('Case')
const versioned = z.object({ id: uuid, version: z.number().int() })
const batchResult = z.object({ versions: z.record(z.string(), z.number()) })
const MAX_ROWS = 20_000
export const caseFilter = z.object({ q: z.string().max(200), verdicts: z.array(verdict), caseIds: z.array(uuid).max(MAX_ROWS) }).partial()
const caseBatch = z
  .object({
    creates: z.array(z.object({ id: uuid, afterId: uuid.nullable(), values, generationId: uuid.optional().openapi({ description: '生成の条件から作ったケースのとき、その生成' }) }).extend(z.object(caseText).partial().shape)).default([]),
    updates: z.array(versioned.extend({ values: values.default({}) }).extend(z.object(caseText).partial().shape)).default([]),
    deletes: z.array(versioned).default([]),
  })
  .refine((b) => b.creates.length + b.updates.length + b.deletes.length <= MAX_ROWS, `一度に保存できるのは${MAX_ROWS.toLocaleString()}行までです`)
const csvFields = z.object(caseText).partial().extend({ values })
const historyItem = z.object({ version: z.number(), at: timestamp, actor: z.string().nullable(), diff: z.unknown() })

export function assetRoutes(app: App): void {
  // ---- フォルダ・仕様 ----
  app.openapi(createRoute({ method: 'get', path: `${P}/folders`, summary: 'フォルダの一覧', request: { params: projectParam, query: kindQuery }, responses: ok(listOf(folder)) }), async (c) =>
    c.json({ items: await specs.listFolders(ctxOf(c), c.req.valid('param').pid, c.req.valid('query').kind) }, 200),
  )
  app.openapi(
    createRoute({ method: 'post', path: `${P}/folders`, summary: 'フォルダの作成', request: { params: projectParam, body: body(z.object({ kind, parentId: uuid.nullable(), name })) }, responses: ok(folder) }),
    async (c) => c.json(await specs.createFolder(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200),
  )
  app.openapi(
    createRoute({ method: 'patch', path: `${P}/folders/{id}`, summary: 'フォルダの名前・場所の変更', request: { params: param, headers: ifMatch, body: body(z.object({ name, parentId: uuid.nullable() }).partial()) }, responses: noContent }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      await specs.updateFolder(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json'))
      return c.body(null, 204)
    },
  )
  app.openapi(createRoute({ method: 'delete', path: `${P}/folders/{id}`, summary: '空のフォルダの削除', request: { params: param }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await specs.deleteFolder(ctxOf(c), pid, id)
    return c.body(null, 204)
  })
  app.openapi(
    createRoute({ method: 'get', path: `${P}/specs`, summary: 'テスト仕様の一覧', request: { params: projectParam, query: kindQuery }, responses: ok(listOf(specSummary.extend({ caseCount: z.number() }))) }),
    async (c) => c.json({ items: await specs.listSpecs(ctxOf(c), c.req.valid('param').pid, c.req.valid('query').kind) }, 200),
  )
  app.openapi(
    createRoute({ method: 'post', path: `${P}/specs`, summary: 'テスト仕様の作成', request: { params: projectParam, body: body(z.object({ kind, folderId: uuid.nullable(), code, name, tags: z.array(z.string().max(100)).max(50).optional() })) }, responses: ok(z.object({ id: uuid })) }),
    async (c) => c.json(await specs.createSpec(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200),
  )
  app.openapi(
    createRoute({ method: 'get', path: `${P}/specs/{id}/usages`, summary: '共通手順を呼び出す仕様', request: { params: param }, responses: ok(listOf(z.object({ id: uuid, kind, code: z.string(), name: z.string(), indirect: z.boolean() }))) }),
    async (c) => { const { pid, id } = c.req.valid('param'); return c.json({ items: await specs.listUsages(ctxOf(c), pid, id) }, 200) },
  )
  app.openapi(createRoute({ method: 'get', path: `${P}/specs/{id}`, summary: 'テスト仕様と定義', request: { params: param }, responses: ok(spec) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await specs.getSpec(ctxOf(c), pid, id), 200)
  })
  app.openapi(
    createRoute({
      method: 'patch', path: `${P}/specs/{id}`, summary: 'テスト仕様の名前・場所・保管',
      request: { params: param, headers: ifMatch, body: body(z.object({ folderId: uuid.nullable(), code, name, description: z.string().max(20_000), tags: z.array(z.string().max(100)).max(50), archived: z.boolean() }).partial()) },
      responses: ok(z.object({ version: z.number() })),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json(await specs.updateSpec(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json')), 200)
    },
  )
  app.openapi(
    createRoute({
      method: 'put', path: `${P}/specs/{id}/definition`, summary: '列・手順・検証の保存', request: { params: param, headers: ifMatch, body: body(definition) },
      responses: ok(z.object({ version: z.number(), convertedCases: z.number().openapi({ description: '列の型の変更に伴い、値を読み直したケースの件数' }) })),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json(await specs.saveDefinition(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json')), 200)
    },
  )

  app.openapi(
    createRoute({
      method: 'post', path: `${P}/specs/{id}/check`, summary: '実行前検査', request: { params: param, body: body(z.object({ environmentId: uuid, caseIds: z.array(uuid).min(1).max(MAX_ROWS), businessDate: z.iso.date().optional() })) },
      responses: ok(z.object({
        total: z.number(), runnable: z.number(), writes: z.array(z.object({ name: z.string(), unclassified: z.boolean() })), setup: z.array(finding),
        dates: z.object({ businessDays: z.array(z.string()), plannedDays: z.array(z.string()) }).nullable(), presets: z.array(z.object({ label: z.string(), day: z.string() })), restored: z.number(), cases: z.array(z.object({ id: uuid, findings: z.array(finding) })),
      })),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json(await checkSpec(ctxOf(c), pid, id, c.req.valid('json')), 200)
    },
  )

  // ---- ケース ----
  app.openapi(createRoute({ method: 'post', path: `${P}/specs/{id}/cases/query`, summary: '条件に合う全ケースのIDと最新結果', request: { params: param, body: body(caseFilter) }, responses: ok(listOf(caseState)) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    const filter = c.req.valid('json')
    if (!filter.q && !filter.verdicts && !filter.caseIds && /\bgzip\b/.test(c.req.header('accept-encoding') ?? '')) {
      return c.body(await cases.allCaseStates(ctxOf(c), pid, id), 200, { 'content-type': 'application/json', 'content-encoding': 'gzip', vary: 'accept-encoding' }) as never
    }
    return c.json({ items: await cases.queryCases(ctxOf(c), pid, id, filter) }, 200)
  })
  app.openapi(
    createRoute({ method: 'post', path: `${P}/specs/{id}/cases/batchGet`, summary: 'ケースの内容（1,000件まで）', request: { params: param, body: body(z.object({ ids: z.array(uuid).min(1).max(1000) })) }, responses: ok(listOf(caseView)) }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json({ items: await cases.getCases(ctxOf(c), pid, id, c.req.valid('json').ids) }, 200)
    },
  )
  app.openapi(
    createRoute({
      method: 'post', path: `${P}/specs/{id}/cases/batchUpdate`, summary: 'ケースの追加・変更・削除（全件成功か、全件不成立）',
      request: { params: param, headers: idempotencyKey, body: body(caseBatch) }, responses: ok(batchResult),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json(await cases.updateCases(ctxOf(c), pid, id, c.req.valid('header')['idempotency-key'], c.req.valid('json')), 200)
    },
  )

  app.openapi(createRoute({
    method: 'get', path: `${P}/specs/{id}/cases/export`, summary: '全ケースのCSV（UTF-8、機密の列は伏せる）', request: { params: param },
    responses: { 200: { description: 'CSV', content: { 'text/csv': { schema: z.string() } } } },
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    const f = await exportCases(ctxOf(c), pid, id)
    return c.body(f.csv, 200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'private, no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` }) as never
  })
  app.openapi(
    createRoute({
      method: 'post', path: `${P}/specs/{id}/cases/import`, summary: 'CSVを取り込むと変わる内容。保存はしない（反映は batchUpdate）',
      request: { params: param, body: body(z.object({ csv: z.string() })) },
      responses: ok(z.object({
        rows: z.number(), unchanged: z.number(), invalid: z.number(), notes: z.array(z.string()),
        creates: z.array(csvFields.extend({ line: z.number() })), updates: z.array(csvFields.extend({ line: z.number(), id: uuid, version: z.number(), stale: z.boolean().openapi({ description: '出力した後に変更された行' }) })),
      })),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json(await planImport(ctxOf(c), pid, id, c.req.valid('json').csv), 200)
    },
  )

  // ---- 履歴 ----
  for (const [path, type] of [['specs', 'spec'], ['cases', 'case'], ['shared-data', 'shared_data'], ['requirements', 'requirement'], ['conditions', 'condition']] as const) {
    app.openapi(createRoute({ method: 'get', path: `${P}/${path}/{id}/history`, summary: '変更履歴（新しい順に200件）', request: { params: param }, responses: ok(listOf(historyItem)) }), async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json({ items: await specs.getHistory(ctxOf(c), pid, type, id) }, 200)
    })
  }

  for (const [path, type] of [['specs', 'spec'], ['cases', 'case'], ['shared-data', 'shared_data']] as const) {
    const at = param.extend({ rev: z.coerce.number().int().min(1) })
    app.openapi(createRoute({ method: 'get', path: `${P}/${path}/{id}/revisions/{rev}`, summary: '過去の版の内容。ケースと共通データは設計者以上', request: { params: at }, responses: ok(z.object({ content: z.unknown().openapi({ type: 'object' }) })) }), async (c) => {
      const { pid, id, rev } = c.req.valid('param')
      return c.json({ content: await restore.getRevision(ctxOf(c), pid, type, id, rev) }, 200)
    })
    app.openapi(createRoute({ method: 'post', path: `${P}/${path}/{id}/revisions/{rev}/restore`, summary: '過去の版を現在の内容にする。間の履歴は残る', request: { params: at, headers: ifMatch }, responses: ok(z.object({ version: z.number() })) }), async (c) => {
      const { pid, id, rev } = c.req.valid('param')
      const { version } = await restore.restoreRevision(ctxOf(c), pid, type, id, rev, versionOf(c.req.valid('header')))
      return c.json({ version }, 200)
    })
  }

  // ---- 共通データ ----
  app.openapi(
    createRoute({ method: 'get', path: `${P}/shared-data/{id}/usages`, summary: '共通データを参照している仕様', request: { params: param }, responses: ok(listOf(z.object({ id: uuid, kind, code: z.string(), name: z.string(), inSteps: z.boolean(), cases: z.number() }))) }),
    async (c) => { const { pid, id } = c.req.valid('param'); return c.json({ items: await shared.listSharedUsages(ctxOf(c), pid, id) }, 200) },
  )
  const set = z.object({ id: uuid, code: z.string(), name: z.string(), columns: z.array(sharedColumn), version: z.number(), rowCount: z.number() }).openapi('SharedDataSet')
  const rowKey = z.string().regex(/^[\w-]{1,100}$/, '英数字と _ - で入力してください')
  const rowFields = { key: rowKey, environmentId: uuid.nullable() }
  app.openapi(createRoute({ method: 'get', path: `${P}/shared-data`, summary: '共通データの集合', request: { params: projectParam }, responses: ok(listOf(set)) }), async (c) =>
    c.json({ items: await shared.listSharedSets(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(createRoute({ method: 'post', path: `${P}/shared-data`, summary: '共通データの集合の作成', request: { params: projectParam, body: body(z.object({ code: key, name })) }, responses: ok(z.object({ id: uuid })) }), async (c) =>
    c.json(await shared.createSharedSet(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200),
  )
  app.openapi(
    createRoute({ method: 'patch', path: `${P}/shared-data/{id}`, summary: '共通データの名称・列・保管', request: { params: param, headers: ifMatch, body: body(z.object({ name, columns: z.array(sharedColumn).max(100), archived: z.boolean() }).partial()) }, responses: ok(z.object({ version: z.number() })) }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json(await shared.updateSharedSet(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json')), 200)
    },
  )
  app.openapi(
    createRoute({ method: 'get', path: `${P}/shared-data/{id}/rows`, summary: '共通データの行', request: { params: param }, responses: ok(listOf(z.object({ id: uuid, ...rowFields, values, version: z.number() }))) }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json({ items: await shared.listSharedRows(ctxOf(c), pid, id) }, 200)
    },
  )
  app.openapi(
    createRoute({
      method: 'post', path: `${P}/shared-data/{id}/rows/batchUpdate`, summary: '共通データの行の追加・変更・削除',
      request: {
        params: param, headers: idempotencyKey,
        body: body(z.object({
          creates: z.array(z.object({ id: uuid, ...rowFields, values })).max(2000).default([]),
          updates: z.array(versioned.extend(z.object(rowFields).partial().shape).extend({ values: values.default({}) })).max(2000).default([]),
          deletes: z.array(versioned).max(2000).default([]),
        })),
      },
      responses: ok(batchResult),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json(await shared.updateSharedRows(ctxOf(c), pid, id, c.req.valid('header')['idempotency-key'], c.req.valid('json')), 200)
    },
  )
  app.openapi(createRoute({ method: 'get', path: `${P}/references`, summary: 'ケースから参照できる値の候補', request: { params: projectParam }, responses: ok(listOf(z.object({ path: z.string(), label: z.string() }))) }), async (c) =>
    c.json({ items: await shared.listReferences(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
}
