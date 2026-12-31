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
    return send(404, { error: { message: 'not found' } })
  })
  await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, scenarios, queries, received, hooks, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()) }) }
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
}
