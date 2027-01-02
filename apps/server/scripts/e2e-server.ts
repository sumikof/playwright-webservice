import { serve } from '@hono/node-server'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { FileArtifactStore } from '../src/artifact-store.js'
import { createDb, createReadyCheck, migrationsFolder } from '../src/db/client.js'
import * as s from '../src/db/schema/index.js'
import { createApp } from '../src/http/app.js'
import { createLogger } from '../src/logger.js'
import { createQueue, enqueueWith, migrateQueue } from '../src/queue.js'
import { Engine } from '../src/run/engine.js'
import { listenEvents } from '../src/run/events.js'
import { startWorker } from '../src/run/worker.js'
import { SecretBox } from '../src/service/secret-box.js'
import * as environments from '../src/service/environments.js'
import { hashPassword } from '../src/service/password.js'
import { CALLBACK, Oidc } from '../src/service/oidc.js'
import { startIdp } from '../test/fake-idp.js'
import { addOrderOperations, startFakeEngine } from '../test/fake-engine.js'
import { seedOrders, seedRunnable, seedScenario } from './demo-data.js'

/** 画面試験用のサーバー。起動のたびに専用DB(pws_e2e)を作り直し、画面とAPIを同じオリジンで提供する */
const adminUrl = process.env.DATABASE_URL ?? 'postgres://pws:pws@localhost:5432/pws_dev'
const port = Number(process.env.PORT ?? 4173)
const admin = new pg.Client({ connectionString: adminUrl })
await admin.connect()
await admin.query('drop database if exists pws_e2e with (force)')
await admin.query('create database pws_e2e')
await admin.end()

const { db, pool } = createDb(Object.assign(new URL(adminUrl), { pathname: '/pws_e2e' }).href)
await migrate(db, { migrationsFolder })
const passwordHash = await hashPassword('e2e password 123')
const user = async (loginName: string, displayName: string, isSystemAdmin = false): Promise<string> => {
  const [u] = await db.insert(s.appUser).values({ displayName, isSystemAdmin }).returning()
  await db.insert(s.localCredential).values({ userId: u!.id, loginName, passwordHash })
  return u!.id
}
await user('admin', '管理 太郎', true)
const tester = await user('tester', '試験 花子')
const others = [await user('layout', '配置 次郎'), await user('partner', '同僚 三郎')]
const [project] = await db.insert(s.project).values({ code: 'SALES', name: '販売管理刷新' }).returning()
await db.insert(s.projectMember).values([tester, ...others].map((userId) => ({ projectId: project!.id, userId, role: 'admin' as const })))

const envProject = (await db.insert(s.project).values({ code: 'ENV', name: '環境設定の試験' }).returning())[0]!
await db.insert(s.projectMember).values({ projectId: envProject.id, userId: await user('setup', '設定 四郎'), role: 'admin' })

const queueUrl = Object.assign(new URL(adminUrl), { pathname: '/pws_e2e' }).href
await migrateQueue(queueUrl)
const boss = createQueue(queueUrl)
await boss.start()
// 社内の認証。LDAP は決まった人だけの代わりのもの、OIDC は本物のサーバー(利用者名を入力すると、その人になる)
const publicUrl = `http://localhost:${port}`
const idp = await startIdp(publicUrl + CALLBACK)
idp.people.set('sso-suzuki', { name: '鈴木 六郎', preferred_username: 'suzuki@corp', email: 'suzuki@corp.example', groups: ['qa-team'] })
idp.people.set('sso-hanako', { name: '試験 花子', preferred_username: 'hanako@corp', groups: [] })
const ldap = {
  issuer: 'ldap:corp.example', label: '社内アカウント（AD）',
  keyOf: (name: string) => name.trim(),
  authenticate: async (name: string, password: string) => (/^ad-[a-z]+$/.test(name) && password === 'ad password' ? { provider: 'ldap' as const, issuer: 'ldap:corp.example', subject: `guid-${name}`, name, displayName: `社員 ${name}`, email: null, groups: [] } : undefined),
}
const auth = { local: 'all' as const, unknownUser: 'reject' as const, ldap, oidc: new Oidc({ issuer: idp.issuer, clientId: 'pws', clientSecret: 'test-only', publicUrl, scope: 'openid profile email', groupsClaim: 'groups', label: '社内SSO' }) }
const settings = { auth, publicUrl, enqueue: enqueueWith(boss), secrets: SecretBox.parse(`e2e:${Buffer.alloc(32, 1).toString('base64')}`), allowedHosts: ['localhost', '127.0.0.1'], artifacts: new FileArtifactStore(mkdtempSync(join(tmpdir(), 'pws-e2e-'))) }
await startFakeEngine(port + 1)
const orders = await startFakeEngine(port + 2)
addOrderOperations(orders)
for (const name of ['failure.png', 'trace.zip']) orders.files.set(name, readFileSync(new URL(`../../../e2e/fixtures/${name}`, import.meta.url)))
// 得意先 LOST は、受け付けた直後に応答が消える
orders.hooks.handle = (r, res) => {
  if (r.method !== 'POST' || r.body?.customer !== 'LOST') return false
  res.destroy()
  return true
}
const ctx = { db, settings, actor: { userId: tester, isSystemAdmin: false, channel: 'cli' as const } }
const systemId = (await environments.createSystem(ctx, project!.id, { code: 'sales', name: '販売管理' })).id
const environmentId = (await environments.createEnvironment(ctx, project!.id, { name: 'ST' })).id
await environments.putEndpoint(ctx, project!.id, environmentId, systemId, 0, { apiBaseUrl: orders.url, maxConcurrency: 4, allowSensitive: false, enabled: true })
await environments.syncEndpoint(ctx, project!.id, environmentId, systemId, false)

await seedOrders(db, project!.id, tester, 10_000)
await seedRunnable(ctx, project!.id, 'IT-RUN', '受注の実行', 30)
await seedRunnable(ctx, project!.id, 'IT-PHONE', 'スマートフォンで確かめる実行', 2)

// 業務シナリオは環境の業務日付を動かすため、プロジェクトと利用者を分ける
const scenarioUser = await user('scenario', '業務 五郎')
const [scenarioProject] = await db.insert(s.project).values({ code: 'SCEN', name: '業務シナリオの試験' }).returning()
await db.insert(s.projectMember).values({ projectId: scenarioProject!.id, userId: scenarioUser, role: 'admin' })
const scenarioCtx = { ...ctx, actor: { ...ctx.actor, userId: scenarioUser } }
const sales = (await environments.createSystem(scenarioCtx, scenarioProject!.id, { code: 'sales', name: '販売管理' })).id
const st = (await environments.createEnvironment(scenarioCtx, scenarioProject!.id, { name: 'ST' })).id
await environments.putEndpoint(scenarioCtx, scenarioProject!.id, st, sales, 0, { apiBaseUrl: orders.url, maxConcurrency: 4, allowSensitive: false, enabled: true })
// 業務日付を、画面の操作で知る。2回目に確かめたときに終わる
orders.scenarios.set('date-screen', { summary: '業務日付を画面で見る', input: { type: 'object', properties: { menu: { type: 'string' } }, required: ['menu'] }, data: { type: 'object', nullable: true, properties: { businessDate: { type: 'string' } } } })
const ordersRun = orders.behaviour.run
let looked = 0
orders.behaviour.run = (id, p) => (id !== 'date-screen' ? ordersRun(id, p) : ++looked < 2 ? undefined : { status: 'passed', data: { businessDate: '2026/12/31' } })
await environments.syncEndpoint(scenarioCtx, scenarioProject!.id, st, sales, false)
// 取得の方法を変える試験が、ほかのシナリオの業務日付を動かさないよう、環境を分ける
const byScreen = (await environments.createEnvironment(scenarioCtx, scenarioProject!.id, { name: '画面で確認する環境' })).id
await environments.putEndpoint(scenarioCtx, scenarioProject!.id, byScreen, sales, 0, { apiBaseUrl: orders.url, maxConcurrency: 4, allowSensitive: false, enabled: true })
await environments.syncEndpoint(scenarioCtx, scenarioProject!.id, byScreen, sales, false)
await seedScenario(scenarioCtx, scenarioProject!.id, st)

const logger = createLogger('warn', 'e2e')
await startWorker(boss, new Engine({ db, settings }), logger, { concurrency: 4 })
const app = createApp({
  logger, db, settings, events: listenEvents(queueUrl, logger), checkReady: createReadyCheck(pool),
  webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)),
})
serve({ fetch: app.fetch, port }, () => console.log(`e2e server: http://localhost:${port}`))
