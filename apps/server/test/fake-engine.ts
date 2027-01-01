import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

type Schema = Record<string, unknown>
export interface FakeScenario { summary: string; input: Schema; data: Schema }
export interface Received { method: string; path: string; headers: IncomingMessage['headers']; body: any } // eslint-disable-line @typescript-eslint/no-explicit-any

const json = (schema: Schema): Schema => ({ content: { 'application/json': { schema } } })

/** 既存 playwright-api と同じ形の応答を返す偽物。障害の再現にだけ使い、契約の確認は実物で行う */
export async function startFakeEngine(port = 0) {
  const scenarios = new Map<string, FakeScenario>([
    ['login', { summary: 'ログイン', input: { type: 'object', properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } }, required: ['email', 'password'] }, data: { type: 'object', nullable: true, properties: { userName: { type: 'string' } }, required: ['userName'] } }],
  ])
  const queries = new Map<string, FakeScenario>([
    ['products', { summary: '商品', input: { type: 'object', properties: { minPrice: { type: 'integer', minimum: 0, default: 0 } } }, data: { type: 'array', items: { type: 'object', properties: { id: { type: 'number' } } } } }],
  ])
  const received: Received[] = []
  /** 応答を差し替える。true を返すと既定の応答をしない */
  const hooks: { handle?: ((req: Received, res: ServerResponse) => boolean | Promise<boolean>) | undefined } = {}
  /** 実行の結果を決める。undefined の間は実行中 */
  const behaviour: { run: (id: string, params: any) => object | undefined; query: (id: string, params: any) => object[] } = { // eslint-disable-line @typescript-eslint/no-explicit-any
    run: () => ({ status: 'passed', data: null }), query: () => [],
  }
  /** 証跡の中身。名前だけで引く */
  const files = new Map<string, Buffer>()
  const runs = new Map<string, { id: string; params: unknown }>()
  const doc = (): unknown => ({
    openapi: '3.0.0',
    paths: Object.fromEntries([
      ...[...scenarios].flatMap(([id, s]) => [
        [`/scenarios/${id}/runs`, { post: { requestBody: json(s.input) } }],
        [`/scenarios/${id}/runs/{runId}`, { get: { responses: { 200: json({ type: 'object', properties: { runId: { type: 'string' }, data: s.data } }) } } }],
      ]),
      ...[...queries].map(([id, q]) => [`/queries/${id}`, { post: { requestBody: json(q.input), responses: { 200: json({ type: 'object', properties: { rows: q.data } }) } } }]),
    ]),
  })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const text = Buffer.concat(chunks).toString()
    const r: Received = { method: req.method!, path: req.url!, headers: req.headers, body: text ? JSON.parse(text) : undefined }
    received.push(r)
    if (await hooks.handle?.(r, res)) return
    const send = (status: number, body: unknown): unknown => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const list = (m: Map<string, FakeScenario>): unknown => [...m].map(([id, s]) => ({ id, summary: s.summary, tags: ['t'] }))
    if (r.path === '/health') return send(200, { status: 'ok' })
    if (r.path === '/scenarios') return send(200, list(scenarios))
    if (r.path === '/queries') return send(200, list(queries))
    if (r.path === '/doc') return send(200, doc())
    const submit = /^\/scenarios\/([^/]+)\/runs$/.exec(r.path)
    if (submit && r.method === 'POST' && scenarios.has(submit[1]!)) {
      const runId = `run-${runs.size + 1}`
      runs.set(runId, { id: submit[1]!, params: r.body })
      return send(202, { runId, status: 'queued' })
    }
    const lookup = /^\/scenarios\/([^/]+)\/runs\/([^/]+)$/.exec(r.path)
    const run = lookup && runs.get(lookup[2]!)
    if (run) {
      const now = new Date().toISOString()
      const base = { runId: lookup[2], startedAt: now, finishedAt: null, steps: [], data: null, error: null, artifacts: [], params: run.params }
      return send(200, { ...base, status: 'running', ...behaviour.run(run.id, run.params) })
    }
    const file = /^\/runs\/[^/]+\/artifacts\/([^/]+)$/.exec(r.path)
    const content = file && files.get(decodeURIComponent(file[1]!))
    if (content) return res.writeHead(200, { 'content-type': 'text/html' }).end(content)
    const query = /^\/queries\/([^/]+)$/.exec(r.path)
    if (query && queries.has(query[1]!)) {
      const rows = behaviour.query(query[1]!, r.body)
      return send(200, { rows, rowCount: rows.length })
    }
    return send(404, { error: { message: 'not found' } })
  })
  await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, scenarios, queries, received, hooks, behaviour, runs, files, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()) }) }
}
export type FakeEngine = Awaited<ReturnType<typeof startFakeEngine>>

/** 受注登録と、その結果を調べる照会。手順・実行の試験に使う */
export function addOrderOperations(engine: FakeEngine): void {
  engine.scenarios.set('order-create', {
    summary: '受注を登録する',
    input: { type: 'object', properties: { customer: { type: 'string' }, qty: { type: 'string' }, password: { type: 'string', format: 'password' } }, required: ['customer'] },
    data: { type: 'object', nullable: true, properties: { status: { type: 'string' }, orderId: { type: 'string', nullable: true }, message: { type: 'string', nullable: true } } },
  })
  engine.queries.set('orders', {
    summary: '受注を照会する', input: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
    data: { type: 'array', items: { type: 'object', properties: { qty: { type: 'number' }, customer: { type: 'string' } } } },
  })
  // 得意先が X なら業務エラー、CRASH なら異常終了。それ以外は登録し、照会で見つかる
  const orders = new Map<string, { customer: string; qty: number }>()
  engine.behaviour.run = (_id, p: { customer: string; qty?: string; password?: string }) => {
    if (p.customer === 'CRASH') return { status: 'failed', error: { message: `画面が見つかりません ${p.password ?? ''}` }, steps: [{ name: '受注画面を開く', status: 'failed', durationMs: 12, error: { message: 'timeout' } }], artifacts: [{ kind: 'screenshot', name: 'failure.png' }, { kind: 'trace', name: 'trace.zip' }] }
    if (p.customer === 'X') return { status: 'passed', data: { status: 'NG', orderId: null, message: '得意先が登録されていません' } }
    const orderId = `O-${p.customer}`
    orders.set(orderId, { customer: p.customer, qty: Number(p.qty ?? 0) })
    return { status: 'passed', steps: [{ name: '登録', status: 'passed', durationMs: 34 }], data: { status: 'OK', orderId, message: '登録しました' } }
  }
  engine.behaviour.query = (_id, p: { orderId: string }) => [orders.get(p.orderId)].filter((o) => o !== undefined)
}

/** 業務日付とバッチの状態を、照会で答える。日付の書式は、よくある YYYYMMDD とする */
export function addStateQueries(engine: FakeEngine): { businessDate: string; batches: Map<string, string> } {
  const target = { businessDate: '20261001', batches: new Map<string, string>() }
  const rowsOf = (properties: object) => ({ type: 'array', items: { type: 'object', properties } })
  engine.queries.set('business-date', { summary: '業務日付', input: { type: 'object', properties: {} }, data: rowsOf({ business_date: { type: 'string' } }) })
  engine.queries.set('batch-status', { summary: 'バッチの状態', input: { type: 'object', properties: { batch: { type: 'string' }, date: { type: 'string' } }, required: ['batch', 'date'] }, data: rowsOf({ status: { type: 'string' } }) })
  const others = engine.behaviour.query
  engine.behaviour.query = (id, p) => {
    if (id === 'business-date') return [{ business_date: target.businessDate }]
    if (id === 'batch-status') { const status = target.batches.get(`${p.batch}:${p.date}`); return status ? [{ status }] : [] }
    return others(id, p)
  }
  return target
}
