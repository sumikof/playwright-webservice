import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { openSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { ColumnDef, StepDef } from '@pws/shared'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { createDb, migrationsFolder } from '../src/db/client.js'
import * as s from '../src/db/schema/index.js'
import { createQueue, enqueueWith, migrateQueue } from '../src/queue.js'
import { createCalendar } from '../src/service/calendars.js'
import { queryCases, updateCases } from '../src/service/cases.js'
import type { Ctx } from '../src/service/context.js'
import * as environments from '../src/service/environments.js'
import { cancel, confirmWait, getAttempt, listAttempts, reconcile, startRun } from '../src/service/runs.js'
import { putSource, recordState } from '../src/service/state.js'
import { SecretBox } from '../src/service/secret-box.js'
import { createSpec, saveDefinition } from '../src/service/specs.js'

/**
 * 製品のWorker(dist)と実物の playwright-api で、結合テストの実行を通しで確かめる。
 *   DATABASE_URL=... PLAYWRIGHT_API_DIR=<playwright-api の場所> npx tsx --conditions=development apps/server/scripts/verify-real-engine.ts
 * 専用DB(pws_real)を作り直す。playwright-api とデモ業務アプリは、このスクリプトが起動して止める
 */
const adminUrl = process.env.DATABASE_URL!
const apiDir = process.env.PLAYWRIGHT_API_DIR!
const [DEMO, API] = [4531, 4532]
const url = Object.assign(new URL(adminUrl), { pathname: '/pws_real' }).href
const workDir = await mkdtemp(join(tmpdir(), 'pws-real-'))
const runsDir = join(workDir, 'runs')
await mkdir(runsDir)
const demoDb = join(workDir, 'demo.sqlite')
const seed = new DatabaseSync(demoDb)
seed.exec(await readFile(join(apiDir, 'fixtures/demo-db/seed.sql'), 'utf8'))
seed.close()
const workerLog = openSync(join(workDir, 'worker.log'), 'a')
const children = new Set<ChildProcess>()
const start = (args: string[], env: Record<string, string>, cwd?: string): ChildProcess => {
  const c = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', cwd ? 'ignore' : workerLog, 'inherit'], ...(cwd && { cwd }) })
  children.add(c)
  return c
}
const startApi = async (): Promise<ChildProcess> => {
  const c = start(['--import', 'tsx', 'src/index.ts'], { PORT: String(API), BASE_URL: `http://localhost:${DEMO}`, RUNS_DIR: runsDir, DB_DIALECT: 'sqlite', DB_SQLITE_FILE: demoDb }, apiDir)
  for (let i = 0; ; i++) {
    if (await fetch(`http://localhost:${API}/health`).then((r) => r.ok, () => false)) return c
    if (i > 100) throw new Error('playwright-api が起動しません')
    await sleep(100)
  }
}
const keys = `v:${Buffer.alloc(32, 7).toString('base64')}`
const startWorker = (): ChildProcess => start([fileURLToPath(new URL('../dist/worker.js', import.meta.url))], { DATABASE_URL: url, ARTIFACT_DIR: join(workDir, 'artifacts'), SECRET_KEYS: keys, ENGINE_ALLOWED_HOSTS: 'localhost', WORKER_CONCURRENCY: '4' })
const kill = (c: ChildProcess): void => { c.kill('SIGKILL'); children.delete(c) }

let failures = 0
const check = (name: string, ok: boolean, detail: unknown = ''): void => {
  if (!ok) failures++
  console.log(`${ok ? '○' : '×'} ${name}${detail === '' ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}

const admin = new pg.Client({ connectionString: adminUrl })
await admin.connect()
await admin.query('drop database if exists pws_real with (force)')
await admin.query('create database pws_real')
await admin.end()
const { db, pool } = createDb(url)
const boss = createQueue(url)
try {
  await migrate(db, { migrationsFolder })
  await migrateQueue(url)
  await boss.start()
  start(['--import', 'tsx', 'fixtures/demo-app/server.ts'], { PORT: String(DEMO) }, apiDir)
  let api = await startApi()

  const [user] = await db.insert(s.appUser).values({ displayName: '検証', isSystemAdmin: false }).returning()
  const [project] = await db.insert(s.project).values({ code: 'REAL', name: '実物での検証' }).returning()
  const pid = project!.id
  await db.insert(s.projectMember).values({ projectId: pid, userId: user!.id, role: 'admin' })
  const ctx: Ctx = { db, settings: { enqueue: enqueueWith(boss), secrets: SecretBox.parse(keys), allowedHosts: ['localhost'] }, actor: { userId: user!.id, isSystemAdmin: false, channel: 'cli' } }
  const system = await environments.createSystem(ctx, pid, { code: 'demo', name: 'デモ' })
  const env = await environments.createEnvironment(ctx, pid, { name: '検証' })
  await environments.putEndpoint(ctx, pid, env.id, system.id, 0, { apiBaseUrl: `http://localhost:${API}`, maxConcurrency: 2, allowSensitive: true, enabled: true })
  await environments.syncEndpoint(ctx, pid, env.id, system.id, false)
  await environments.putSecret(ctx, pid, 'pw', 'correct-password')
  await environments.putValue(ctx, pid, env.id, 'pw', 0, { secretName: 'pw' })
  const operations = await environments.listOperations(ctx, pid)
  const op = (id: string): string => operations.find((o) => o.externalId === id)!.id

  const ref = (path: string) => ({ from: 'ref' as const, path })
  const col = (key: string, type: ColumnDef['type'], role: ColumnDef['role']): ColumnDef => ({ key, title: key, type, role, required: false, sensitive: false })
  const { id: specId } = await createSpec(ctx, pid, { kind: 'integration', folderId: null, code: 'IT', name: 'ログインと商品' })
  await saveDefinition(ctx, pid, specId, 1, {
    columns: [col('email', 'text', 'input'), col('min', 'number', 'input'), col('expUser', 'text', 'expected'), col('expCount', 'number', 'expected')],
    steps: [
      { key: 'login', name: 'ログイン', kind: 'operation', operationId: op('login'), inputs: { email: ref('input.email'), password: ref('env.pw') }, assertions: [{ name: '利用者名', enabled: true, rule: { op: 'eq', actual: ref('steps.login.userName'), expected: ref('expected.expUser') } }] },
      { key: 'products', name: '商品照会', kind: 'operation', operationId: op('products'), inputs: { minPrice: ref('input.min') }, assertions: [{ name: '件数', enabled: true, rule: { op: 'eq', actual: ref('steps.products.rowCount'), expected: ref('expected.expCount') } }] },
    ] as StepDef[],
  })
  const addCases = async (sid: string, rows: { email: string; min: number; count: number }[]): Promise<string[]> => {
    let afterId: string | null = null
    const creates = rows.map((r) => {
      const row = { id: randomUUID(), afterId, code: randomUUID(), values: { email: { k: 'text' as const, v: r.email }, min: { k: 'number' as const, v: String(r.min) }, expUser: { k: 'text' as const, v: 'テストユーザー' }, expCount: { k: 'number' as const, v: String(r.count) } } }
      afterId = row.id
      return row
    })
    await updateCases(ctx, pid, sid, randomUUID(), { creates, updates: [], deletes: [] })
    return creates.map((r) => r.id)
  }
  const run = (caseIds: string[]) => startRun(ctx, pid, randomUUID(), { specId, environmentId: env.id, caseIds, fresh: false })
  const latest = async (caseId: string) => getAttempt(ctx, pid, (await listAttempts(ctx, pid, caseId))[0]!.id)
  const until = async (label: string, done: () => Promise<boolean>, seconds = 40): Promise<void> => {
    for (const end = Date.now() + seconds * 1000; !(await done());) {
      if (Date.now() > end) throw new Error(`時間切れ: ${label}`)
      await sleep(100)
    }
  }
  const good = { email: 'user@example.com', min: 400, count: 2 }

  let worker = startWorker()
  const first = await addCases(specId, [good, { ...good, count: 9 }, { ...good, email: 'other@example.com' }])
  await run(first)
  await until('3件の終了', async () => (await Promise.all(first.map(latest))).every((a) => a.finishedAt !== null))
  const [pass, fail, error] = await Promise.all(first.map(latest))
  check('正常に終わり、期待どおりなら PASS', pass!.verdict === 'PASS', pass!.steps.map((x) => [x.name, x.output]))
  check('件数の期待が違えば FAIL', fail!.verdict === 'FAIL', fail!.steps[1]!.assertions[0]!.reason)
  check('ログインに失敗したら ERROR', error!.verdict === 'ERROR', error!.steps[0]!.error)
  await until('証跡の取り込み', async () => (await pool.query(`select 1 from artifact where status = 'pending'`)).rowCount === 0)
  const shown = (x: typeof pass) => x!.steps.flatMap((y) => y.artifacts.map((f) => [f.kind, f.name, f.status, f.contentType, f.sizeBytes]))
  const [ok, ng] = [shown(await latest(first[0]!)), shown(await latest(first[2]!))]
  check('成功時の画像を取り込む', ok.length === 1 && ok[0]![3] === 'image/png', ok)
  check('失敗時の画像を取り込み、機密を入力した操作の Trace は取り込まない', ng.some((f) => f[3] === 'image/png') && ng.some((f) => f[0] === 'trace' && f[2] === 'withheld'), ng)
  const dump = JSON.stringify([pass, fail, error]) + JSON.stringify((await pool.query('select * from step_execution')).rows) + JSON.stringify((await pool.query('select * from step_submission')).rows)
  const stored = await Promise.all((await readdir(join(workDir, 'artifacts'), { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => readFile(join(f.parentPath, f.name), 'latin1')))
  const log = await readFile(join(workDir, 'worker.log'), 'utf8')
  check('パスワードを平文で残さない（DB・証跡・ログ）', stored.length > 0 && log.length > 0 && ![dump, log, ...stored].some((x) => x.includes('correct-password')), { 証跡: stored.length, ログ文字数: log.length })

  // Workerを実行中に強制終了し、別のWorkerへ引き継ぐ
  const before = (await readdir(runsDir)).length
  const many = await addCases(specId, Array.from({ length: 12 }, () => good))
  await run(many)
  const running = async (): Promise<boolean> => (await pool.query(`select 1 from step_execution where status = 'RUNNING'`)).rowCount! > 0
  await until('外部の実行の開始', running)
  kill(worker)
  worker = startWorker()
  await until('引き継ぎ後の終了', async () => (await pool.query(`select 1 from execution_attempt where finished_at is null and status <> 'RECONCILE'`)).rowCount === 0, 60)
  const after = await Promise.all(many.map(latest))
  const submitted = Number((await pool.query(`select count(*) from step_submission b join step_execution e on e.id = b.step_execution_id where e.step_path = 'login'`)).rows[0].count) - 3
  check('Workerの強制終了後も続きが進む', after.every((a) => a.verdict === 'PASS' || a.status === 'RECONCILE'), after.map((a) => a.verdict).join(' '))
  check('二重に送らない', submitted === 12 && (await readdir(runsDir)).length - before === 12, { 送信記録: submitted, 実行の記録: (await readdir(runsDir)).length - before })

  // playwright-api を実行中に強制終了して起動し直す
  const [lost] = await addCases(specId, [good]) as [string]
  await run([lost])
  await until('外部の実行の開始', running)
  kill(api)
  api = await startApi()
  await until('結果確認への移行', async () => (await latest(lost)).status === 'RECONCILE', 60)
  const stuck = (await latest(lost)).steps[0]!
  check('playwright-api の再起動で結果が不明になれば、再送せず確認を求める', stuck.submissions.length === 1, stuck.reason)
  await reconcile(ctx, pid, stuck.id, { result: 'done', comment: '検証', output: { userName: 'テストユーザー' } })
  await until('確認後の終了', async () => (await latest(lost)).finishedAt !== null)
  check('確認して値を補えば、続きから終わる', (await latest(lost)).verdict === 'PASS')

  // 2営業日のシナリオ。画面操作 → DB照会の結果を待つ → 翌営業日の照会 → 人の確認。待つ間に Worker を止める
  const calendar = await createCalendar(ctx, pid, { name: '営業日', closedWeekdays: [0, 6], exceptions: [] })
  await environments.updateEnvironment(ctx, pid, env.id, 1, { calendarId: calendar.id })
  const today = (date: string) => recordState(ctx, pid, env.id, { kind: 'business_date', key: '', date, note: '' })
  await putSource(ctx, pid, env.id, 'business_date', '', 0, { operationId: null, inputs: {}, valuePath: '', successValue: '' })
  await today('2026-10-02')
  const { id: flowId } = await createSpec(ctx, pid, { kind: 'scenario', folderId: null, code: 'SC', name: '登録から翌営業日まで' })
  const three = { op: 'eq' as const, expected: { from: 'const' as const, value: { k: 'number' as const, v: '3' } } }
  await saveDefinition(ctx, pid, flowId, 1, {
    columns: [col('email', 'text', 'input'), col('min', 'number', 'input'), col('expUser', 'text', 'expected'), col('expCount', 'number', 'expected')],
    steps: [
      { key: 'login', name: 'ログイン', kind: 'operation', operationId: op('login'), inputs: { email: ref('input.email'), password: ref('env.pw') }, assertions: [] },
      { key: 'arrive', name: '商品の追加待ち', kind: 'wait', condition: { all: [{ kind: 'query', operationId: op('products'), inputs: { minPrice: ref('input.min') }, until: { ...three, actual: ref('steps.arrive.rowCount') } }] }, assertions: [] },
      { key: 'next', name: '翌営業日の照会', kind: 'operation', day: 1, operationId: op('products'), inputs: { minPrice: ref('input.min') }, assertions: [{ name: '件数', enabled: true, rule: { ...three, actual: ref('steps.next.rowCount') } }] },
      { key: 'eye', name: '目視', kind: 'manual', day: 1, instruction: '帳票', requireComment: false, assertions: [] },
    ] as StepDef[],
  })
  const [flow] = await addCases(flowId, [good]) as [string]
  await startRun(ctx, pid, randomUUID(), { specId: flowId, environmentId: env.id, caseIds: [flow], fresh: false })
  const stepOf = async (key: string) => (await latest(flow)).steps.find((x) => x.key === key)!
  await until('照会を待つ状態', async () => (await stepOf('arrive')).waits[0]?.lastEvaluatedAt != null)
  check('照会の結果が条件を満たすまで待つ', (await stepOf('arrive')).status === 'WAITING', (await stepOf('arrive')).waits[0]!.evidence?.message)
  kill(worker)
  const target = new DatabaseSync(demoDb)
  target.exec(`insert into products (id, name, price) values (4, '商品D', 700)`)
  target.close()
  worker = startWorker()
  // 次の確認は最長60秒後。止めたときにジョブも失われていれば、掃引が拾うまでさらに60秒余りかかる
  const resumed = Date.now()
  await until('待機の成立', async () => (await stepOf('arrive')).status === 'COMPLETED', 150)
  console.log(`  待機の成立まで ${Math.round((Date.now() - resumed) / 1000)}秒`)
  await until('業務日付の確認', async () => (await stepOf('next')).observedBusinessDate !== null)
  check('待つ間に Worker が止まっても続き、業務日付が進むまで翌日の工程を送らない', (await stepOf('next')).status === 'READY', [(await latest(flow)).businessDays, (await stepOf('next')).reason])
  await today('2026-10-05')
  await until('人の確認', async () => (await stepOf('eye')).status === 'WAITING', 60)
  await confirmWait(ctx, pid, (await stepOf('eye')).waits.find((w) => w.kind === 'manual')!.id, { result: 'ok', comment: '' })
  await until('シナリオの終了', async () => (await latest(flow)).finishedAt !== null)
  const ended = await latest(flow)
  check('業務日付が進むと翌営業日（週末を除く）の工程が動き、人の確認で終わる', ended.verdict === 'PASS' && ended.steps[0]!.submissions.length === 1, ended.steps.map((x) => `${x.name} ${x.status}`))

  // 10,000件の開始と取消(Workerを止め、開始そのものの時間を測る)
  kill(worker)
  const bulk = (await createSpec(ctx, pid, { kind: 'integration', folderId: null, code: 'BULK', name: '1万件' })).id
  const detail = await db.query.specColumn.findMany()
  await saveDefinition(ctx, pid, bulk, 1, { columns: detail.filter((c) => c.specId === specId).map((c) => col(c.key, c.type, c.role)), steps: [{ key: 'products', name: '商品照会', kind: 'operation', operationId: op('products'), inputs: { minPrice: ref('input.min') }, assertions: [] }] as StepDef[] })
  const ids: string[] = []
  for (let i = 0; i < 10; i++) ids.push(...await addCases(bulk, Array.from({ length: 1000 }, () => good)))
  const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => { const t = performance.now(); const r = await work(); return [r, Math.round(performance.now() - t)] }
  const [batch, startMs] = await timed(() => startRun(ctx, pid, randomUUID(), { specId: bulk, environmentId: env.id, caseIds: ids, fresh: false }))
  const [, stateMs] = await timed(() => queryCases(ctx, pid, bulk, {}))
  const [, cancelMs] = await timed(() => cancel(ctx, pid, { batchId: batch.batchId }))
  // 統計情報が古い、開始した直後にも速いこと。上限はCIの遅さを見込んだ値
  check('10,000件を開始でき、直後の結果も1秒以内に取れる', batch.started === 10_000 && stateMs < 1000, { 開始ms: startMs, 結果の取得ms: stateMs, 取消ms: cancelMs })
} finally {
  for (const c of children) c.kill('SIGKILL')
  await boss.stop({ graceful: false })
  await pool.end()
  await rm(workDir, { recursive: true, force: true })
}
console.log(failures === 0 ? 'すべて確認できました' : `${failures}件が期待と違います`)
process.exit(failures === 0 ? 0 : 1)
