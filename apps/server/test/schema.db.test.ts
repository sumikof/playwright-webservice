import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Db, migrationsFolder } from '../src/db/client.js'
import * as s from '../src/db/schema/index.js'

const adminUrl = process.env.DATABASE_URL ?? 'postgres://pws:pws@localhost:5432/pws_dev'
const name = `pws_test_${randomUUID().slice(0, 8)}`
const url = Object.assign(new URL(adminUrl), { pathname: `/${name}` }).href
let db: Db
let pool: pg.Pool

/** drizzle は元のDBエラーを cause に入れる */
const pgCode = async (p: PromiseLike<unknown>): Promise<string | undefined> => {
  try {
    await p
    return undefined
  } catch (err) {
    const e = err as { code?: string; cause?: { code?: string } }
    return e.cause?.code ?? e.code
  }
}
const FK = '23503'
const UNIQUE = '23505'
const CHECK = '23514'
const RESTRICT = '23001'
const one = <T>(rows: T[]): T => rows[0]!

async function seedProject() {
  const user = one(await db.insert(s.appUser).values({ displayName: '試験担当' }).returning())
  const project = one(await db.insert(s.project).values({ code: randomUUID(), name: 'P' }).returning())
  const projectId = project.id
  const env = one(await db.insert(s.environment).values({ projectId, name: '結合' }).returning())
  const spec = one(await db.insert(s.testSpec).values({ projectId, kind: 'integration', code: 'S1', name: '受注登録' }).returning())
  const testCase = one(await db.insert(s.testCase).values({ projectId, specId: spec.id, code: 'Q01', position: 1 }).returning())
  const revision = one(
    await db.insert(s.assetRevision).values({ projectId, assetType: 'spec', assetId: spec.id, revision: 1, contentHash: 'h', content: {} }).returning(),
  )
  const batch = one(
    await db.insert(s.runBatch).values({ projectId, environmentId: env.id, requestedBy: user.id, idempotencyKey: 'k1' }).returning(),
  )
  const execution = one(
    await db.insert(s.execution).values({ projectId, batchId: batch.id, caseId: testCase.id, environmentId: env.id }).returning(),
  )
  const attemptValues = { projectId, executionId: execution.id, requestedBy: user.id, specRevisionId: revision.id, caseRevisionId: revision.id }
  const attempt = one(await db.insert(s.executionAttempt).values({ ...attemptValues, attemptNo: 1 }).returning())
  const step = one(
    await db.insert(s.stepExecution).values({ projectId, attemptId: attempt.id, stepPath: 'order', kind: 'operation', sideEffect: 'write' }).returning(),
  )
  return { user, projectId, env, spec, testCase, revision, batch, execution, attemptValues, attempt, step }
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  await admin.query(`create database ${name}`)
  await admin.end()
  ;({ db, pool } = createDb(url))
  await migrate(db, { migrationsFolder })
})
afterAll(async () => {
  await pool.end()
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  await admin.query(`drop database ${name}`)
  await admin.end()
})

describe('プロジェクト分離', () => {
  it('他プロジェクトの資産を参照する行をDBが拒否する', async () => {
    const [a, b] = [await seedProject(), await seedProject()]
    expect(await pgCode(db.insert(s.testCase).values({ projectId: a.projectId, specId: b.spec.id, code: 'X', position: 1 }))).toBe(FK)
    expect(
      await pgCode(db.insert(s.runBatch).values({ projectId: a.projectId, environmentId: b.env.id, requestedBy: a.user.id, idempotencyKey: 'x' })),
    ).toBe(FK)
    expect(
      await pgCode(db.insert(s.executionAttempt).values({ ...a.attemptValues, attemptNo: 9, specRevisionId: b.revision.id, })),
    ).toBeOneOf([FK, UNIQUE])
  })
})

describe('版と履歴', () => {
  it('確定版は更新も削除もできない(AT-04)', async () => {
    const { revision } = await seedProject()
    const where = eq(s.assetRevision.id, revision.id)
    expect(await pgCode(db.update(s.assetRevision).set({ content: { a: 1 } }).where(where))).toBe(RESTRICT)
    expect(await pgCode(db.delete(s.assetRevision).where(where))).toBe(RESTRICT)
  })
  it('手動判定は追記だけできる(AT-08)', async () => {
    const { projectId, attempt, user } = await seedProject()
    const v = { projectId, attemptId: attempt.id, reviewerId: user.id, comment: '画面を確認' }
    const review = one(await db.insert(s.manualReview).values({ ...v, verdict: 'PASS' }).returning())
    expect(await pgCode(db.update(s.manualReview).set({ verdict: 'FAIL' }).where(eq(s.manualReview.id, review.id)))).toBe(RESTRICT)
    expect(await pgCode(db.insert(s.manualReview).values({ ...v, verdict: 'PENDING' }))).toBe(CHECK)
  })
  it('保持期間の削除処理だけが履歴を削除できる', async () => {
    const row = one(await db.insert(s.auditLog).values({ channel: 'rest', action: 'x', outcome: 'ok' }).returning())
    expect(await pgCode(db.delete(s.auditLog).where(eq(s.auditLog.id, row.id)))).toBe(RESTRICT)
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local pws.retention = 'on'`)
      await tx.delete(s.auditLog).where(eq(s.auditLog.id, row.id))
    })
    expect(await db.select().from(s.auditLog).where(eq(s.auditLog.id, row.id))).toEqual([])
  })
})

describe('実行の整合性', () => {
  it('同じ実行要求の再送で実行を二つ作らない', async () => {
    const { projectId, env, user } = await seedProject()
    expect(
      await pgCode(db.insert(s.runBatch).values({ projectId, environmentId: env.id, requestedBy: user.id, idempotencyKey: 'k1' })),
    ).toBe(UNIQUE)
  })
  it('前の試行が終わるまで次の試行を作れない', async () => {
    const { attempt, attemptValues } = await seedProject()
    expect(await pgCode(db.insert(s.executionAttempt).values({ ...attemptValues, attemptNo: 2 }))).toBe(UNIQUE)
    await db.update(s.executionAttempt).set({ finishedAt: new Date() }).where(eq(s.executionAttempt.id, attempt.id))
    await db.insert(s.executionAttempt).values({ ...attemptValues, attemptNo: 2 })
  })
  it('並列工程による同名変数の上書きを拒否する', async () => {
    const { attempt, step } = await seedProject()
    const v = { attemptId: attempt.id, name: 'orderId', sourceStepId: step.id }
    await db.insert(s.runVariable).values({ ...v, value: 'O-1' })
    expect(await pgCode(db.insert(s.runVariable).values({ ...v, value: 'O-2' }))).toBe(UNIQUE)
    expect(await pgCode(db.update(s.runVariable).set({ value: 'O-3' }).where(eq(s.runVariable.attemptId, attempt.id)))).toBe(RESTRICT)
  })
  it('取得できなかった証跡は理由なしに保存できず、ファイルなしで取得済みにできない', async () => {
    const { projectId, step } = await seedProject()
    const v = { projectId, stepExecutionId: step.id, kind: 'trace', name: 'trace.zip' } as const
    expect(await pgCode(db.insert(s.artifact).values({ ...v, status: 'unavailable' }))).toBe(CHECK)
    expect(await pgCode(db.insert(s.artifact).values({ ...v, status: 'available' }))).toBe(CHECK)
    await db.insert(s.artifact).values({ ...v, status: 'withheld', statusReason: '機密を含む可能性がある' })
  })
})

describe('利用者の識別', () => {
  it('同じ外部IDを二人に結び付けられず、一人に複数の外部IDを結び付けられる(AT-11)', async () => {
    const [a, b] = await db.insert(s.appUser).values([{ displayName: 'A', email: 'x@example.com' }, { displayName: 'B', email: 'x@example.com' }]).returning()
    const ldap = { provider: 'ldap', issuer: 'ldap:corp.example', subject: randomUUID() } as const
    await db.insert(s.userIdentity).values([
      { userId: a!.id, ...ldap },
      { userId: a!.id, provider: 'oidc', issuer: 'https://idp.example', subject: 'sub-1' },
    ])
    expect(await pgCode(db.insert(s.userIdentity).values({ userId: b!.id, ...ldap }))).toBe(UNIQUE)
  })
})
