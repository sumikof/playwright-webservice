import { and, asc, eq, ilike, isNull, or, sql } from 'drizzle-orm'
import { appUser, localCredential, projectMember, userSession } from '../db/schema/index.js'
import { audit, type Ctx, requireSystemAdmin, type Tx } from './context.js'
import { AppError, conflict, notFound, uniqueOr } from './errors.js'
import { hashPassword } from './password.js'

const columns = {
  id: appUser.id, displayName: appUser.displayName, email: appUser.email, isSystemAdmin: appUser.isSystemAdmin,
  disabledAt: appUser.disabledAt, version: appUser.version, loginName: localCredential.loginName,
  identities: sql<IdentityView[]>`coalesce((select json_agg(json_build_object('id', i.id, 'provider', i.provider, 'issuer', i.issuer, 'subject', i.subject, 'name', i.name, 'groups', i.groups, 'lastLoginAt', i.last_login_at) order by i.created_at) from user_identity i where i.user_id = ${appUser.id} and i.provider <> 'local'), '[]')`,
}
export type IdentityView = { id: string; provider: 'ldap' | 'oidc'; issuer: string; subject: string; name: string | null; groups: string[]; lastLoginAt: string | null }
/** 一覧で見分けるための名前。ローカルの利用者名がなければ、外部のログイン名 */
export const shownName = sql<string | null>`coalesce(${localCredential.loginName}, (select i.name from user_identity i where i.user_id = ${appUser.id} and i.name is not null order by i.last_login_at desc nulls last limit 1))`
export type UserView = { id: string; displayName: string; email: string | null; isSystemAdmin: boolean; disabledAt: Date | null; version: number; loginName: string | null; identities: IdentityView[] }

const find = async (tx: Tx, id: string): Promise<UserView | undefined> =>
  (await tx.select(columns).from(appUser).leftJoin(localCredential, eq(localCredential.userId, appUser.id)).where(eq(appUser.id, id)))[0]

export const likePattern = (q: string): string => `%${q.replace(/[\\%_]/g, '\\$&')}%`

export async function listUsers({ db, actor }: Ctx): Promise<UserView[]> {
  requireSystemAdmin(actor)
  return db.select(columns).from(appUser).leftJoin(localCredential, eq(localCredential.userId, appUser.id)).orderBy(asc(appUser.displayName), asc(appUser.id))
}

export interface NewUser {
  loginName: string
  displayName: string
  email?: string | undefined
  password: string
  isSystemAdmin?: boolean | undefined
}

export async function createUser({ db, actor }: Ctx, input: NewUser): Promise<UserView> {
  requireSystemAdmin(actor)
  const passwordHash = await hashPassword(input.password)
  return uniqueOr(
    db.transaction(async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ displayName: input.displayName, email: input.email ?? null, isSystemAdmin: input.isSystemAdmin ?? false })
        .returning({ id: appUser.id })
      const id = user!.id
      await tx.insert(localCredential).values({ userId: id, loginName: input.loginName, passwordHash, mustChange: true })
      await audit(tx, actor, { action: 'user.create', targetType: 'user', targetId: id, detail: { loginName: input.loginName, isSystemAdmin: input.isSystemAdmin ?? false } })
      return (await find(tx, id))!
    }),
    'loginName', '同じ利用者名がすでに使われています',
  )
}

export interface UserPatch {
  displayName?: string | undefined
  email?: string | null | undefined
  isSystemAdmin?: boolean | undefined
  disabled?: boolean | undefined
}

export async function updateUser({ db, actor }: Ctx, id: string, version: number, patch: UserPatch): Promise<UserView> {
  requireSystemAdmin(actor)
  return db.transaction(async (tx) => {
    // 同時に2人の管理者が互いを外すと誰もいなくなるため、管理者の変更は1件ずつ行う
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('pws.system_admin'))`)
    const before = await find(tx, id)
    if (!before) throw notFound()
    const { disabled, ...rest } = patch
    const updated = await tx
      .update(appUser)
      .set({ ...rest, ...(disabled !== undefined && { disabledAt: disabled ? (before.disabledAt ?? new Date()) : null }), version: sql`${appUser.version} + 1` })
      .where(and(eq(appUser.id, id), eq(appUser.version, version)))
      .returning({ id: appUser.id })
    if (updated.length === 0) throw conflict(before)
    const [admin] = await tx.select({ id: appUser.id }).from(appUser).where(and(eq(appUser.isSystemAdmin, true), isNull(appUser.disabledAt))).limit(1)
    if (!admin) throw new AppError('INVALID_STATE', 'システム管理者が1人もいなくなるため、変更できません')
    if (disabled) await tx.delete(userSession).where(eq(userSession.userId, id))
    await audit(tx, actor, { action: 'user.update', targetType: 'user', targetId: id, detail: patch })
    return (await find(tx, id))!
  })
}

/** 管理者による再設定。次のログインで本人に変更を求める */
export async function resetPassword({ db, actor }: Ctx, id: string, password: string): Promise<void> {
  requireSystemAdmin(actor)
  const passwordHash = await hashPassword(password)
  await db.transaction(async (tx) => {
    const rows = await tx
      .update(localCredential)
      .set({ passwordHash, mustChange: true, failedCount: 0, lockedUntil: null, changedAt: new Date() })
      .where(eq(localCredential.userId, id))
      .returning({ id: localCredential.userId })
    if (rows.length === 0) throw notFound()
    await tx.delete(userSession).where(eq(userSession.userId, id))
    await audit(tx, actor, { action: 'user.reset_password', targetType: 'user', targetId: id })
  })
}

export type MemberCandidate = { id: string; displayName: string; loginName: string | null }

/** プロジェクトへ追加する利用者を探す。認可は呼び出し側で済ませる */
export function searchCandidates(db: Ctx['db'], projectId: string, q: string): Promise<MemberCandidate[]> {
  return db
    .select({ id: appUser.id, displayName: appUser.displayName, loginName: shownName })
    .from(appUser)
    .leftJoin(localCredential, eq(localCredential.userId, appUser.id))
    .where(
      and(
        isNull(appUser.disabledAt),
        or(ilike(appUser.displayName, likePattern(q)), ilike(shownName, likePattern(q))),
        sql`not exists (select 1 from ${projectMember} m where m.project_id = ${projectId} and m.user_id = ${appUser.id} and not m.via_group)`,
      ),
    )
    .orderBy(asc(appUser.displayName))
    .limit(20)
}
