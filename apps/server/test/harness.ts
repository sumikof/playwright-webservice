import { randomUUID } from 'node:crypto'
import type { ProjectRole } from '@pws/shared'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { createDb, type Db, migrationsFolder } from '../src/db/client.js'
import * as s from '../src/db/schema/index.js'
import { createApp } from '../src/http/app.js'
import { createLogger } from '../src/logger.js'
import type { Events } from '../src/run/events.js'
import type { Settings } from '../src/service/context.js'
import { SecretBox } from '../src/service/secret-box.js'
import { hashPassword } from '../src/service/password.js'

const adminUrl = process.env.DATABASE_URL ?? 'postgres://pws:pws@localhost:5432/pws_dev'
const admin = async (sql: string): Promise<void> => {
  const client = new pg.Client({ connectionString: adminUrl })
  await client.connect()
  await client.query(sql)
  await client.end()
}

export interface TestDb {
  db: Db
  pool: pg.Pool
  url: string
  drop: () => Promise<void>
}

/** 試験ごとに専用のDBを作り、終了時に消す */
export async function createTestDb(): Promise<TestDb> {
  const name = `pws_test_${randomUUID().slice(0, 8)}`
  await admin(`create database ${name}`)
  const url = Object.assign(new URL(adminUrl), { pathname: `/${name}` }).href
  const { db, pool } = createDb(url)
  await migrate(db, { migrationsFolder })
  const drop = async (): Promise<void> => {
    await pool.end()
    // 終了処理中の接続を強制切断すると、試験と無関係なエラーになる。閉じるまで少し待ち、残っていれば強制する
    for (let i = 0; i < 20; i++) {
      if (await admin(`drop database ${name}`).then(() => true, () => false)) return
      await new Promise((ok) => setTimeout(ok, 50))
    }
    await admin(`drop database ${name} with (force)`)
  }
  return { db, pool, url, drop }
}

export const PASSWORD = 'correct horse battery'
let hash: Promise<string> | undefined

export interface TestResponse<T = any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  status: number
  body: T
  headers: Headers
}

/** ログイン済みの利用者としてAPIを呼ぶ */
export class Client {
  cookie = ''
  csrf = ''
  constructor(private readonly app: ReturnType<typeof createApp>, readonly userId: string, readonly loginName: string) {}

  async raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<TestResponse> {
    const res = await this.app.request(path, {
      method,
      headers: { cookie: this.cookie, 'x-csrf-token': this.csrf, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    const json = res.headers.get('content-type')?.includes('json')
    return { status: res.status, body: json ? JSON.parse(text) : text, headers: res.headers }
  }
  async login(password = PASSWORD): Promise<TestResponse> {
    const res = await this.raw('POST', '/api/v1/auth/login', { loginName: this.loginName, password })
    this.cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!
    if (res.status === 204) this.csrf = (await this.get('/api/v1/me')).body.csrfToken
    return res
  }
  get = (path: string): Promise<TestResponse> => this.raw('GET', path)
  post = (path: string, body: unknown = {}, headers = {}): Promise<TestResponse> => this.raw('POST', path, body, headers)
  /** 再送を見分けるキーを付けて送る */
  batch = (path: string, body: unknown, key: string = randomUUID()): Promise<TestResponse> => this.raw('POST', path, body, { 'idempotency-key': key })
  put = (path: string, body: unknown, version?: number): Promise<TestResponse> => this.raw('PUT', path, body, version === undefined ? {} : { 'if-match': `"${version}"` })
  patch = (path: string, version: number, body: unknown): Promise<TestResponse> => this.raw('PATCH', path, body, { 'if-match': `"${version}"` })
  delete = (path: string): Promise<TestResponse> => this.raw('DELETE', path)
}

/** 登録されたジョブ。試験が順に処理する */
export const jobs: { id: string; at: number; force?: boolean }[] = []
export const settings: Settings = {
  enqueue: async (_tx, ids, after = 0, force = false) => void jobs.push(...ids.map((id) => ({ id, at: Date.now() + after * 1000, force }))),
  secrets: SecretBox.parse(`k1:${Buffer.alloc(32, 7).toString('base64')}`), allowedHosts: ['127.0.0.1', 'localhost'] }

export const noEvents = { subscribe: () => () => {}, close: async () => {} }
export function createHarness({ db }: TestDb, events: Events = noEvents, more: Partial<Settings> = {}) {
  const app = createApp({ logger: createLogger('silent', 'test'), db, settings: Object.keys(more).length > 0 ? { ...settings, ...more } : settings, events, checkReady: async () => {} })
  const user = async (opts: { systemAdmin?: boolean; login?: boolean } = {}): Promise<Client> => {
    const loginName = `u${randomUUID().slice(0, 8)}`
    const [u] = await db.insert(s.appUser).values({ displayName: `利用者 ${loginName}`, isSystemAdmin: opts.systemAdmin ?? false }).returning()
    await db.insert(s.localCredential).values({ userId: u!.id, loginName, passwordHash: await (hash ??= hashPassword(PASSWORD)) })
    const client = new Client(app, u!.id, loginName)
    if (opts.login !== false) await client.login()
    return client
  }
  const join = (projectId: string, userId: string, role: ProjectRole): Promise<unknown> =>
    db.insert(s.projectMember).values({ projectId, userId, role }).execute()
  /** 役割ごとに1人ずつと、所属しない人 */
  const project = async () => {
    const [p] = await db.insert(s.project).values({ code: randomUUID().slice(0, 8), name: '販売管理' }).returning()
    const id = p!.id
    const [viewer, executor, designer, admin, outsider, sysadmin] = await Promise.all([user(), user(), user(), user(), user(), user({ systemAdmin: true })])
    await Promise.all([join(id, viewer.userId, 'viewer'), join(id, executor.userId, 'executor'), join(id, designer.userId, 'designer'), join(id, admin.userId, 'admin')])
    return { id, base: `/api/v1/projects/${id}`, viewer, executor, designer, admin, outsider, sysadmin }
  }
  return { app, user, join, project }
}
export type Harness = ReturnType<typeof createHarness>
export type TestProject = Awaited<ReturnType<Harness['project']>>
