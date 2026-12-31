import { serve } from '@hono/node-server'
import { fileURLToPath } from 'node:url'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { createDb, createReadyCheck, migrationsFolder } from '../src/db/client.js'
import * as s from '../src/db/schema/index.js'
import { createApp } from '../src/http/app.js'
import { createLogger } from '../src/logger.js'
import { SecretBox } from '../src/service/secret-box.js'
import { hashPassword } from '../src/service/password.js'
import { startFakeEngine } from '../test/fake-engine.js'
import { seedOrders } from './demo-data.js'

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

await seedOrders(db, project!.id, tester, 10_000)

const app = createApp({
  logger: createLogger('warn', 'e2e'), db, settings: { secrets: SecretBox.parse(`e2e:${Buffer.alloc(32, 1).toString('base64')}`), allowedHosts: ['localhost', '127.0.0.1'] }, checkReady: createReadyCheck(pool),
  webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)),
})
await startFakeEngine(port + 1)
serve({ fetch: app.fetch, port }, () => console.log(`e2e server: http://localhost:${port}`))
