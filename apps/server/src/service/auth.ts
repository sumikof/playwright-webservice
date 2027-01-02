import { createHash, randomBytes } from 'node:crypto'
import { and, eq, isNull, lt, ne, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { appUser, localCredential, loginThrottle, userIdentity, userSession } from '../db/schema/index.js'
import { type Actor, audit, type Ctx, type Tx } from './context.js'
import { AppError } from './errors.js'
import { type AuthSettings, LOCAL_ONLY } from './external-auth.js'
import { hashPassword, loginFailed, verifyPassword } from './password.js'

const IDLE_MINUTES = 60
export const SESSION_HOURS = 12
const MAX_FAILURES = 5
const LOCK_MINUTES = 15

const digest = (token: string): string => createHash('sha256').update(token).digest('hex')
const minutes = (n: number) => sql`make_interval(mins => ${n})`

export type Origin = Omit<Actor, 'userId' | 'isSystemAdmin'>

export interface Session {
  actor: Actor
  tokenHash: string
  csrfToken: string
  mustChangePassword: boolean
  /** どの方式でログインしたか */
  provider: 'local' | 'ldap' | 'oidc'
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

/** ログインの成立。Cookie に入れる値を返し、DBにはハッシュだけを残す */
export async function issueSession(tx: Tx, origin: Origin, userId: string, identityId: string, detail?: unknown): Promise<{ token: string }> {
  const token = randomBytes(32).toString('base64url')
  await tx.delete(userSession).where(lt(userSession.expiresAt, sql`now()`))
  await tx.insert(userSession).values({
    tokenHash: digest(token), userId, identityId, csrfToken: randomBytes(32).toString('base64url'),
    expiresAt: sql`now() + make_interval(hours => ${SESSION_HOURS})`,
  })
  await audit(tx, { ...origin, userId }, { action: 'auth.login', detail })
  return { token }
}

export async function login(db: Db, origin: Origin, input: { loginName: string; password: string }, auth: AuthSettings = LOCAL_ONLY): Promise<{ token: string }> {
  if (auth.local === 'off') throw new AppError('FORBIDDEN', 'この方法ではログインできません')
  const checked = await checkPassword(db, { loginName: input.loginName }, input.password)
  const [user] = checked ? await db.select().from(appUser).where(and(eq(appUser.id, checked.userId), isNull(appUser.disabledAt))) : []
  if (!checked?.ok || !user || (auth.local === 'admin' && !user.isSystemAdmin)) {
    // 入力された利用者名は記録しない(誤ってパスワードを入力することがある)
    await audit(db, { ...origin, ...(checked && { userId: checked.userId }) }, { action: 'auth.login', outcome: 'failure' })
    throw loginFailed()
  }
  return db.transaction(async (tx) => {
    const [identity] = await tx
      .insert(userIdentity)
      .values({ userId: user.id, provider: 'local', issuer: 'local', subject: user.id, lastLoginAt: new Date() })
      .onConflictDoUpdate({ target: [userIdentity.issuer, userIdentity.subject], set: { lastLoginAt: new Date() } })
      .returning({ id: userIdentity.id })
    return issueSession(tx, origin, user.id, identity!.id)
  })
}

/**
 * 外部の認証サーバーへ試す前に、回数を1つ使う。ローカルと同じ5回・15分。
 * 際限なく試されて、ADのアカウントが停止するのを防ぐ。
 */
export async function throttled<T>(db: Db, issuer: string, name: string, work: () => Promise<T | undefined>): Promise<T | undefined> {
  const t = loginThrottle
  const key = digest(`${issuer}\n${name.trim().toLowerCase()}`)
  const next = sql`case when ${t.lockedUntil} is null then ${t.failedCount} + 1 else 1 end`
  // 1つの文で行う。分けると、同時に成功したログインが行を消し、正しいパスワードを拒むことがある
  const taken = await db.insert(t).values({ key, failedCount: 1 }).onConflictDoUpdate({
    target: t.key, setWhere: sql`${t.lockedUntil} is null or ${t.lockedUntil} <= now()`,
    set: { failedCount: next, lockedUntil: sql`case when ${next} >= ${MAX_FAILURES} then now() + ${minutes(LOCK_MINUTES)} end`, updatedAt: new Date() },
  }).returning({ key: t.key })
  if (taken.length === 0) return undefined
  // 認証サーバーにつながらない間の試みは、失敗に数えない
  const giveBack = (): Promise<unknown> => db.update(t).set({ failedCount: sql`greatest(${t.failedCount} - 1, 0)`, lockedUntil: null }).where(eq(t.key, key))
  const result = await work().catch(async (err: unknown) => { await giveBack(); throw err })
  if (result !== undefined) await db.delete(t).where(eq(t.key, key))
  return result
}

/** 毎回DBを確認し、無効化や権限の変更を次の要求から反映する */
export async function resolveSession(db: Db, origin: Origin, token: string): Promise<Session | undefined> {
  const tokenHash = digest(token)
  const [row] = await db
    .select({
      userId: appUser.id, isSystemAdmin: appUser.isSystemAdmin, csrfToken: userSession.csrfToken, mustChange: localCredential.mustChange, provider: userIdentity.provider,
      stale: sql<boolean>`${userSession.lastSeenAt} < now() - ${minutes(1)}`,
    })
    .from(userSession)
    .innerJoin(appUser, eq(appUser.id, userSession.userId))
    .leftJoin(localCredential, eq(localCredential.userId, appUser.id))
    .leftJoin(userIdentity, eq(userIdentity.id, userSession.identityId))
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
    tokenHash, csrfToken: row.csrfToken, provider: row.provider ?? 'local',
    // 仮パスワードを変えるまで止めるのは、そのパスワードで入った場合だけ
    mustChangePassword: (row.provider ?? 'local') === 'local' && (row.mustChange ?? false),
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
