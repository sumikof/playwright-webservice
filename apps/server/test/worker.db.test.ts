import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { PgBoss } from 'pg-boss'
import { createLogger } from '../src/logger.js'
import { createQueue, enqueueWith, migrateQueue } from '../src/queue.js'
import { type Events, listenEvents } from '../src/run/events.js'
import { addOrderOperations, type FakeEngine, startFakeEngine } from './fake-engine.js'
import { createHarness, createTestDb, type Harness, settings, type TestDb } from './harness.js'

/** 本物のキューと、別プロセスの Worker で確かめる */
let t: TestDb
let h: Harness
let api: FakeEngine
let boss: PgBoss
let events: Events
const workers: ChildProcess[] = []
const previous = settings.enqueue
const startWorker = async (): Promise<ChildProcess> => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--conditions=development', 'src/worker.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, DATABASE_URL: t.url, SECRET_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}`, ENGINE_ALLOWED_HOSTS: '127.0.0.1' },
  })
  workers.push(child)
  await new Promise<void>((ok, fail) => {
    child.stdout!.on('data', (d: Buffer) => { if (d.toString().includes('worker started')) ok() })
    child.once('exit', (code) => fail(new Error(`worker exited: ${code}`)))
  })
  return child
}
beforeAll(async () => {
  t = await createTestDb()
  await migrateQueue(t.url)
  boss = createQueue(t.url, { max: 1, supervise: false })
  await boss.start()
  settings.enqueue = enqueueWith(boss)
  events = listenEvents(t.url, createLogger('silent', 'test'))
  h = createHarness(t, events)
  api = await startFakeEngine()
  addOrderOperations(api)
}, 30_000)
afterAll(async () => {
  settings.enqueue = previous
  await Promise.all(workers.filter((w) => w.exitCode === null && w.signalCode === null).map((w) => new Promise((ok) => { w.once('exit', ok); w.kill('SIGTERM') })))
  await Promise.all([boss.stop({ graceful: false }), events.close(), api.close()])
  await t.drop()
}, 30_000)

it('Workerを強制終了しても、別のWorkerが続きを進め、二重に送らない。変化は画面へ通知される', async () => {
  const p = await h.project()
  const systemId = (await p.admin.post(`${p.base}/systems`, { code: 'sales', name: '販売管理' })).body.id as string
  const envId = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id as string
  const endpoint = `${p.base}/environments/${envId}/endpoints/${systemId}`
  await p.admin.put(endpoint, { apiBaseUrl: api.url, maxConcurrency: 3, allowSensitive: false, enabled: true }, 0)
  await p.designer.post(`${endpoint}/sync`)
  const op = (await p.viewer.get(`${p.base}/operations`)).body.items.find((o: { externalId: string }) => o.externalId === 'order-create').id
  const specId = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: 'IT', name: '受注' })).body.id as string
  const ref = (path: string) => ({ from: 'ref', path })
  const step = (key: string) => ({ key, name: key, kind: 'operation', operationId: op, inputs: { customer: ref('input.customer') }, assertions: [{ name: '状態', enabled: true, rule: { op: 'eq', actual: ref(`steps.${key}.status`), expected: { from: 'const', value: { k: 'text', v: 'OK' } } } }] })
  await p.designer.put(`${p.base}/specs/${specId}/definition`, { columns: [{ key: 'customer', title: '得意先', role: 'input', type: 'text', required: false, sensitive: false }], steps: [step('first'), step('second')] }, 1)
  const ids = Array.from({ length: 6 }, () => randomUUID())
  await p.designer.batch(`${p.base}/specs/${specId}/cases/batchUpdate`, { creates: ids.map((id, i) => ({ id, afterId: null, values: { customer: { k: 'text', v: `C${i}` } } })) })

  // 権限のない人は購読できない
  expect((await p.outsider.get(`${p.base}/events`)).status).toBe(404)
  const abort = new AbortController()
  const stream = await h.app.request(`${p.base}/events`, { headers: { cookie: p.viewer.cookie }, signal: abort.signal })
  const reader = stream.body!.getReader()
  let changes = 0
  void (async () => { for (;;) { const r = await reader.read(); if (r.done) return; changes += new TextDecoder().decode(r.value).split('event: change').length - 1 } })().catch(() => {})

  // 最初のWorkerは、外部の実行中に強制終了する
  let finish = false
  const decide = api.behaviour.run
  api.behaviour.run = (id, params) => (finish ? decide(id, params) : undefined)
  const first = await startWorker()
  const { batchId } = (await p.executor.batch(`${p.base}/batches`, { specId, environmentId: envId, caseIds: ids })).body
  const submits = () => api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs')).length
  await expect.poll(submits, { timeout: 10_000 }).toBe(3)
  await expect.poll(() => api.received.filter((r) => r.path.includes('/runs/')).length, { timeout: 10_000 }).toBeGreaterThan(2)
  await new Promise((ok) => { first.once('exit', ok); first.kill('SIGKILL') })
  finish = true
  await Promise.all([startWorker(), startWorker()])
  const progress = async () => (await p.viewer.get(`${p.base}/batches?id=${batchId}`)).body.items[0]
  await expect.poll(progress, { timeout: 40_000, interval: 200 }).toMatchObject({ total: 6, finished: 6, verdicts: { PASS: 6 } })
  expect(submits()).toBe(12)
  expect(changes).toBeGreaterThan(2)
  abort.abort()
  await reader.cancel().catch(() => {})

  // 停止要求では、正常に終わる
  const last = workers.at(-1)!
  const code = await new Promise((ok) => { last.once('exit', ok); last.kill('SIGTERM') })
  expect(code).toBe(0)
}, 90_000)
