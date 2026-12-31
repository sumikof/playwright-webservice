import { createHash, randomBytes } from 'node:crypto'
import { and, eq, isNull, lt, ne, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { appUser, localCredential, userIdentity, userSession } from '../db/schema/index.js'
import { type Actor, audit, type Ctx } from './context.js'
import { AppError } from './errors.js'
import { hashPassword, loginFailed, verifyPassword } from './password.js'

const IDLE_MINUTES = 60
export const SESSION_HOURS = 12
const MAX_FAILURES = 5
const LOCK_MINUTES = 15

const digest = (token: string): string => createHash('sha256').update(token).digest('hex')
const minutes = (n: number) => sql`make_interval(mins => ${n})`

type Origin = Omit<Actor, 'userId' | 'isSystemAdmin'>

export interface Session {
  actor: Actor
  tokenHash: string
  csrfToken: string
  mustChangePassword: boolean
}

/**
 * パスワードを確かめる。確かめる前に失敗回数を加え、成功したら0に戻す。
 * 同時に大量の要求が来ても、制限回数を超えて試せない。
 */
async function checkPassword(db: Db, by: { loginName: string } | { userId: string }, password: string): Promise<{ userId: string; ok: boolean } | undefined> {
  const target = 'userId' in by ? eq(localCredential.userId, by.userId) : eq(localCredential.loginName, by.loginName)
  const c = localCredential
  const next = sql`case when ${c.lockedUntil} is null then ${c.failedCount} + 1 else 1 end`
  const [row] = await db
    .update(c)
    .set({ failedCount: next, lockedUntil: sql`case when ${next} >= ${MAX_FAILURES} then now() + ${minutes(LOCK_MINUTES)} end` })
    .where(and(target, sql`(${c.lockedUntil} is null or ${c.lockedUntil} <= now())`))
    .returning({ userId: c.userId, passwordHash: c.passwordHash })
  const ok = await verifyPassword(row?.passwordHash, password)
  if (!row) return undefined
  if (ok) await db.update(c).set({ failedCount: 0, lockedUntil: null }).where(eq(c.userId, row.userId))
  return { userId: row.userId, ok }
}

export async function login(db: Db, origin: Origin, input: { loginName: string; password: string }): Promise<{ token: string }> {
  const checked = await checkPassword(db, { loginName: input.loginName }, input.password)
  const [user] = checked ? await db.select().from(appUser).where(and(eq(appUser.id, checked.userId), isNull(appUser.disabledAt))) : []
  if (!checked?.ok || !user) {
    // 入力された利用者名は記録しない(誤ってパスワードを入力することがある)
    await audit(db, { ...origin, ...(checked && { userId: checked.userId }) }, { action: 'auth.login', outcome: 'failure' })
    throw loginFailed()
  }
  const token = randomBytes(32).toString('base64url')
  await db.transaction(async (tx) => {
    const [identity] = await tx
      .insert(userIdentity)
      .values({ userId: user.id, provider: 'local', issuer: 'local', subject: user.id, lastLoginAt: new Date() })
      .onConflictDoUpdate({ target: [userIdentity.issuer, userIdentity.subject], set: { lastLoginAt: new Date() } })
      .returning({ id: userIdentity.id })
    await tx.delete(userSession).where(lt(userSession.expiresAt, sql`now()`))
    await tx.insert(userSession).values({
      tokenHash: digest(token), userId: user.id, identityId: identity!.id, csrfToken: randomBytes(32).toString('base64url'),
      expiresAt: sql`now() + make_interval(hours => ${SESSION_HOURS})`,
    })
    await audit(tx, { ...origin, userId: user.id }, { action: 'auth.login' })
  })
  return { token }
}

/** 毎回DBを確認し、無効化や権限の変更を次の要求から反映する */
export async function resolveSession(db: Db, origin: Origin, token: string): Promise<Session | undefined> {
  const tokenHash = digest(token)
  const [row] = await db
    .select({
      userId: appUser.id, isSystemAdmin: appUser.isSystemAdmin, csrfToken: userSession.csrfToken, mustChange: localCredential.mustChange,
      stale: sql<boolean>`${userSession.lastSeenAt} < now() - ${minutes(1)}`,
    })
    .from(userSession)
    .innerJoin(appUser, eq(appUser.id, userSession.userId))
    .leftJoin(localCredential, eq(localCredential.userId, appUser.id))
    .where(
      and(
        eq(userSession.tokenHash, tokenHash), isNull(appUser.disabledAt), sql`${userSession.expiresAt} > now()`,
        sql`${userSession.lastSeenAt} > now() - ${minutes(IDLE_MINUTES)}`,
      ),
    )
  if (!row) return undefined
  if (row.stale) await db.update(userSession).set({ lastSeenAt: sql`now()` }).where(eq(userSession.tokenHash, tokenHash))
  return {
    actor: { ...origin, userId: row.userId, isSystemAdmin: row.isSystemAdmin },
    tokenHash, csrfToken: row.csrfToken, mustChangePassword: row.mustChange ?? false,
  }
}

export async function logout(db: Db, session: Session): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(userSession).where(eq(userSession.tokenHash, session.tokenHash))
    await audit(tx, session.actor, { action: 'auth.logout' })
  })
}

/** 変更後は、この画面以外のセッションをすべて失効させる */
export async function changePassword({ db, actor }: Ctx, session: Session, input: { current: string; next: string }): Promise<void> {
  const checked = await checkPassword(db, { userId: actor.userId }, input.current)
  if (!checked?.ok) {
    await audit(db, actor, { action: 'auth.password_change', outcome: 'failure' })
    throw new AppError('VALIDATION_FAILED', '現在のパスワードが違うか、失敗が続いたため一時的に変更できません', {
      issues: [{ path: 'current', message: '現在のパスワードが違います' }],
    })
  }
  if (input.next === input.current) throw new AppError('VALIDATION_FAILED', '現在と違うパスワードにしてください', { issues: [{ path: 'next', message: '現在と同じです' }] })
  const passwordHash = await hashPassword(input.next, 'next')
  await db.transaction(async (tx) => {
    await tx.update(localCredential).set({ passwordHash, mustChange: false, changedAt: new Date() }).where(eq(localCredential.userId, actor.userId))
    await tx.delete(userSession).where(and(eq(userSession.userId, actor.userId), ne(userSession.tokenHash, session.tokenHash)))
    await audit(tx, actor, { action: 'auth.password_change' })
  })
}
