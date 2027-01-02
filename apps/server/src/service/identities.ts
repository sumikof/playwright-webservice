import { and, asc, desc, eq, or, type SQL, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { appUser, groupMapping, localCredential, pendingIdentity, projectMember, userIdentity, userSession } from '../db/schema/index.js'
import type { ProjectRole } from '@pws/shared'
import { issueSession, type Origin, throttled } from './auth.js'
import { audit, type Ctx, requireSystemAdmin, type Tx } from './context.js'
import { AppError, invalid, notFound } from './errors.js'
import { type AuthSettings, type External, groupKey, LOCAL_ONLY } from './external-auth.js'
import { loginFailed } from './password.js'

const lockIdentity = (tx: Tx, issuer: string, subject: string): Promise<unknown> => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pws.identity ${issuer} ${subject}`}))`)

/**
 * グループ由来の所属を、最後に得たグループと対応表から作り直す。手動の所属には触れない。
 * 1人が複数の方式を使うときは、全部のグループのうち最も強い役割にする(移行の途中で権限を失わない)。
 */
export async function syncGroups(tx: Tx, scope: { userId: string } | { projectId: string }): Promise<void> {
  // 対応表の変更とログインが重なっても、片方の結果で消さない
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('pws.group_sync'))`)
  const where = (user: SQL, project: SQL): SQL => ('userId' in scope ? sql`${user} = ${scope.userId}` : sql`${project} = ${scope.projectId}`)
  const m = projectMember
  const before = await tx.select({ projectId: m.projectId, userId: m.userId, role: m.role }).from(m).where(and(m.viaGroup, where(sql`${m.userId}`, sql`${m.projectId}`)))
  await tx.delete(m).where(and(m.viaGroup, where(sql`${m.userId}`, sql`${m.projectId}`)))
  // 列挙型は強い順に並べてあるため、min が最も強い役割になる
  const { rows: after } = await tx.execute<{ projectId: string; userId: string; role: ProjectRole }>(sql`
    insert into project_member (project_id, user_id, role, via_group)
    select g.project_id, i.user_id, min(g.role), true from group_mapping g join user_identity i on i.issuer = g.issuer and g.external_group = any(i.groups)
    where ${where(sql`i.user_id`, sql`g.project_id`)} group by g.project_id, i.user_id
    returning project_id as "projectId", user_id as "userId", role`)
  const keyOf = (r: { projectId: string; userId: string }): string => `${r.projectId} ${r.userId}`
  const was = new Map(before.map((r) => [keyOf(r), r]))
  const is = new Map(after.map((r) => [keyOf(r), r]))
  for (const key of new Set([...was.keys(), ...is.keys()])) {
    const [a, b] = [was.get(key), is.get(key)]
    if (a?.role === b?.role) continue
    const { projectId, userId } = (a ?? b)!
    await audit(tx, { channel: 'web' }, { action: 'member.sync', projectId, targetType: 'user', targetId: userId, detail: { from: a?.role ?? null, to: b?.role ?? null } })
  }
}

/** 認証に成功した人を、利用者に対応付けてログインさせる。メールが同じでも、対応付けの根拠にしない */
export async function signIn(db: Db, origin: Origin, who: External, auth: AuthSettings): Promise<{ token: string }> {
  const result = await db.transaction(async (tx): Promise<{ token: string } | 'disabled' | 'unlinked'> => {
    await lockIdentity(tx, who.issuer, who.subject)
    const i = userIdentity
    const known = and(eq(i.issuer, who.issuer), eq(i.subject, who.subject))
    let [row] = await tx.select({ id: i.id, userId: i.userId, disabledAt: appUser.disabledAt }).from(i).innerJoin(appUser, eq(appUser.id, i.userId)).where(known)
    if (!row) {
      if (auth.unknownUser === 'reject') {
        await remember(tx, who)
        await audit(tx, origin, { action: 'auth.login', outcome: 'failure', detail: { reason: 'unlinked', issuer: who.issuer, subject: who.subject } })
        return 'unlinked'
      }
      const userId = await createFrom(tx, who)
      await audit(tx, { ...origin, userId }, { action: 'user.create', targetType: 'user', targetId: userId, detail: { issuer: who.issuer, subject: who.subject } })
      ;[row] = await tx.select({ id: i.id, userId: i.userId, disabledAt: appUser.disabledAt }).from(i).innerJoin(appUser, eq(appUser.id, i.userId)).where(known)
    }
    if (row!.disabledAt) {
      await audit(tx, { ...origin, userId: row!.userId }, { action: 'auth.login', outcome: 'failure', detail: { reason: 'disabled' } })
      return 'disabled'
    }
    await tx.update(i).set({ name: who.name, groups: who.groups, lastLoginAt: new Date() }).where(eq(i.id, row!.id))
    await syncGroups(tx, { userId: row!.userId })
    return issueSession(tx, origin, row!.userId, row!.id, { provider: who.provider })
  })
  if (result === 'unlinked') throw new AppError('IDENTITY_UNLINKED', 'このアカウントは、まだ利用者として登録されていません。ログインを試したことは記録しました。システム管理者に登録を依頼してください')
  if (result === 'disabled') throw new AppError('FORBIDDEN', 'この利用者は無効になっています。システム管理者に確認してください')
  return result
}

const columnsOf = (who: External) => ({ provider: who.provider, issuer: who.issuer, subject: who.subject, name: who.name, groups: who.groups })
const remember = (tx: Tx, who: External): Promise<unknown> => {
  const values = { ...columnsOf(who), displayName: who.displayName, email: who.email }
  return tx.insert(pendingIdentity).values(values)
    .onConflictDoUpdate({ target: [pendingIdentity.issuer, pendingIdentity.subject], set: { ...values, lastSeenAt: new Date() } })
}
const forget = (tx: Tx, who: Pick<External, 'issuer' | 'subject'>): Promise<unknown> => tx.delete(pendingIdentity).where(and(eq(pendingIdentity.issuer, who.issuer), eq(pendingIdentity.subject, who.subject)))
async function createFrom(tx: Tx, who: External): Promise<string> {
  const [user] = await tx.insert(appUser).values({ displayName: who.displayName, email: who.email }).returning({ id: appUser.id })
  await tx.insert(userIdentity).values({ ...columnsOf(who), userId: user!.id })
  await forget(tx, who)
  return user!.id
}

export async function loginLdap(db: Db, origin: Origin, input: { loginName: string; password: string }, auth: AuthSettings = LOCAL_ONLY): Promise<{ token: string }> {
  const { ldap } = auth
  if (!ldap) throw new AppError('FORBIDDEN', 'この方法ではログインできません')
  const key = ldap.keyOf(input.loginName)
  const who = key === undefined ? undefined : await throttled(db, ldap.issuer, key, () => ldap.authenticate(input.loginName, input.password))
  if (!who) {
    await audit(db, origin, { action: 'auth.login', outcome: 'failure', detail: { provider: 'ldap' } })
    throw loginFailed()
  }
  return signIn(db, origin, who, auth)
}

/** ログイン中の本人が、別の方式のアカウントを自分に加える。方式を移行しても、権限と履歴を引き継ぐ */
export async function linkOwn(db: Db, origin: Origin, userId: string, who: External): Promise<void> {
  await db.transaction((tx) => link(tx, { ...origin, userId }, userId, who))
}

async function link(tx: Tx, actor: Origin & { userId: string }, userId: string, who: Omit<External, 'displayName' | 'email'>): Promise<void> {
  await lockIdentity(tx, who.issuer, who.subject)
  const i = userIdentity
  const [user] = await tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.id, userId)).for('share')
  if (!user) throw notFound()
  const [owner] = await tx.select({ userId: i.userId }).from(i).where(and(eq(i.issuer, who.issuer), eq(i.subject, who.subject)))
  if (owner && owner.userId !== userId) throw new AppError('CONFLICT', 'このアカウントは、すでに別の利用者に結び付いています')
  const [same] = await tx.select({ subject: i.subject }).from(i).where(and(eq(i.userId, userId), eq(i.issuer, who.issuer)))
  if (same && same.subject !== who.subject) throw new AppError('CONFLICT', 'この利用者には、同じ認証先の別のアカウントがすでに結び付いています。先にそれを外してください')
  if (!owner) {
    await tx.insert(i).values({ userId, provider: who.provider, issuer: who.issuer, subject: who.subject, name: who.name, groups: who.groups, linkedBy: actor.userId })
    await audit(tx, actor, { action: 'identity.link', targetType: 'user', targetId: userId, detail: { issuer: who.issuer, subject: who.subject, name: who.name } })
  }
  await forget(tx, who)
  // 全体で1つのロックを使うため、一括の結び付けでは、グループが分からないうちは行わない
  if (who.groups.length > 0) await syncGroups(tx, { userId })
}

export type PendingView = { id: string; provider: 'local' | 'ldap' | 'oidc'; issuer: string; name: string | null; displayName: string; email: string | null; groups: string[]; createdAt: Date; lastSeenAt: Date }
export async function listPending({ db, actor }: Ctx): Promise<PendingView[]> {
  requireSystemAdmin(actor)
  const p = pendingIdentity
  return db.select({ id: p.id, provider: p.provider, issuer: p.issuer, name: p.name, displayName: p.displayName, email: p.email, groups: p.groups, createdAt: p.createdAt, lastSeenAt: p.lastSeenAt })
    .from(p).orderBy(desc(p.lastSeenAt)).limit(500)
}

/** userId があればその利用者に結び付け、なければ新しい利用者を作る */
export async function acceptPending({ db, actor }: Ctx, id: string, userId: string | undefined): Promise<{ userId: string }> {
  requireSystemAdmin(actor)
  return db.transaction(async (tx) => {
    // ログインと同じ順（人、記録）にロックする
    const [found] = await tx.select({ issuer: pendingIdentity.issuer, subject: pendingIdentity.subject }).from(pendingIdentity).where(eq(pendingIdentity.id, id))
    if (!found) throw notFound()
    await lockIdentity(tx, found.issuer, found.subject)
    const [p] = await tx.select().from(pendingIdentity).where(eq(pendingIdentity.id, id)).for('update')
    if (!p) throw notFound()
    const who = { ...p, provider: p.provider as External['provider'] }
    if (userId !== undefined) {
      await link(tx, actor, userId, who)
      return { userId }
    }
    const [known] = await tx.select({ userId: userIdentity.userId }).from(userIdentity).where(and(eq(userIdentity.issuer, p.issuer), eq(userIdentity.subject, p.subject)))
    if (known) {
      // 待つ間に、別の方法で利用者になっていた
      await forget(tx, p)
      return known
    }
    const created = await createFrom(tx, who)
    await audit(tx, actor, { action: 'user.create', targetType: 'user', targetId: created, detail: { issuer: p.issuer, subject: p.subject, name: p.name } })
    await syncGroups(tx, { userId: created })
    return { userId: created }
  })
}

export async function dismissPending({ db, actor }: Ctx, id: string): Promise<void> {
  requireSystemAdmin(actor)
  await db.transaction(async (tx) => {
    const [p] = await tx.delete(pendingIdentity).where(eq(pendingIdentity.id, id)).returning()
    if (!p) throw notFound()
    await audit(tx, actor, { action: 'identity.dismiss', detail: { issuer: p.issuer, subject: p.subject, name: p.name } })
  })
}

/** 外したアカウントのセッションと、そのグループ由来の所属も、その場で失わせる */
export async function unlink({ db, actor }: Ctx, userId: string, identityId: string): Promise<void> {
  requireSystemAdmin(actor)
  await db.transaction(async (tx) => {
    const i = userIdentity
    const [row] = await tx.select().from(i).where(and(eq(i.id, identityId), eq(i.userId, userId))).for('update')
    if (!row) throw notFound()
    if (row.provider === 'local') throw new AppError('INVALID_STATE', 'ローカルのアカウントは外せません。使わせない場合は、利用者を無効にしてください')
    await tx.delete(userSession).where(eq(userSession.identityId, identityId))
    await tx.delete(i).where(eq(i.id, identityId))
    await audit(tx, actor, { action: 'identity.unlink', targetType: 'user', targetId: userId, detail: { issuer: row.issuer, subject: row.subject, name: row.name } })
    await syncGroups(tx, { userId })
  })
}

export interface LinkRow { user: string; subject: string }
export type LinkResult = { line: number; user: string; displayName: string | null; status: 'link' | 'same' | 'error'; message: string | null }
const MAX_LINKS = 5000

/** 移行のための一括の結び付け。1件でも誤りがあれば、何も変えない */
export async function importLinks({ db, actor, settings }: Ctx, input: { provider: 'ldap' | 'oidc'; rows: LinkRow[]; dryRun: boolean }): Promise<{ applied: boolean; rows: LinkResult[] }> {
  requireSystemAdmin(actor)
  const issuer = settings.auth?.[input.provider]?.issuer
  if (!issuer) throw invalid('provider', 'この認証方式は設定されていません')
  if (input.rows.length > MAX_LINKS) throw invalid('rows', `一度に扱えるのは ${MAX_LINKS.toLocaleString()} 件までです`)
  const stop = new Error('dry run')
  const rows: LinkResult[] = []
  const work = db.transaction(async (tx) => {
    const seen = new Set<string>()
    for (const [n, r] of input.rows.entries()) {
      const subject = input.provider === 'ldap' ? r.subject.trim().toLowerCase() : r.subject.trim()
      const result: LinkResult = { line: n + 1, user: r.user, displayName: null, status: 'error', message: null }
      rows.push(result)
      if (subject === '') { result.message = '識別子がありません'; continue }
      if (input.provider === 'ldap' && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(subject)) { result.message = 'objectGUID の形ではありません'; continue }
      if (seen.has(subject)) { result.message = '同じ識別子が、ほかの行にもあります'; continue }
      seen.add(subject)
      // 利用者は、ローカルの利用者名か、すでに結び付いた別の方式のログイン名で探す
      const found = await tx.selectDistinct({ id: appUser.id, displayName: appUser.displayName }).from(appUser)
        .leftJoin(localCredential, eq(localCredential.userId, appUser.id)).leftJoin(userIdentity, eq(userIdentity.userId, appUser.id))
        .where(or(eq(localCredential.loginName, r.user.trim()), sql`lower(${userIdentity.name}) = ${r.user.trim().toLowerCase()}`)).limit(2)
      if (found.length !== 1) { result.message = found.length === 0 ? '利用者が見つかりません' : '同じ名前の利用者が複数います'; continue }
      result.displayName = found[0]!.displayName
      const [same] = await tx.select({ id: userIdentity.id }).from(userIdentity).where(and(eq(userIdentity.userId, found[0]!.id), eq(userIdentity.issuer, issuer), eq(userIdentity.subject, subject)))
      if (same) { result.status = 'same'; continue }
      try {
        await link(tx, actor, found[0]!.id, { provider: input.provider, issuer, subject, name: null, groups: [] })
        result.status = 'link'
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        result.message = err.message
      }
    }
    if (input.dryRun || rows.some((r) => r.status === 'error')) throw stop
  })
  const applied = await work.then(() => true, (err: unknown) => { if (err === stop) return false; throw err })
  return { applied, rows }
}

export type MappingView = { id: string; issuer: string; externalGroup: string; role: ProjectRole }
/** 認可は呼び出し側で済ませる */
export const listMappings = (db: Db, projectId: string): Promise<MappingView[]> =>
  db.select({ id: groupMapping.id, issuer: groupMapping.issuer, externalGroup: groupMapping.externalGroup, role: groupMapping.role }).from(groupMapping)
    .where(eq(groupMapping.projectId, projectId)).orderBy(asc(groupMapping.externalGroup), asc(groupMapping.id))

export async function putMapping({ db, actor, settings }: Ctx, projectId: string, input: { provider: 'ldap' | 'oidc'; externalGroup: string; role: ProjectRole }): Promise<void> {
  const issuer = settings.auth?.[input.provider]?.issuer
  if (!issuer) throw invalid('provider', 'この認証方式は設定されていません')
  const externalGroup = groupKey(issuer, input.externalGroup.trim())
  await db.transaction(async (tx) => {
    await tx.insert(groupMapping).values({ projectId, issuer, externalGroup, role: input.role })
      .onConflictDoUpdate({ target: [groupMapping.projectId, groupMapping.issuer, groupMapping.externalGroup], set: { role: input.role } })
    await audit(tx, actor, { action: 'group_mapping.set', projectId, targetType: 'group', targetId: externalGroup, detail: { issuer, role: input.role } })
    await syncGroups(tx, { projectId })
  })
}
export async function removeMapping({ db, actor }: Ctx, projectId: string, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(groupMapping).where(and(eq(groupMapping.projectId, projectId), eq(groupMapping.id, id))).returning()
    if (!row) throw notFound()
    await audit(tx, actor, { action: 'group_mapping.remove', projectId, targetType: 'group', targetId: row.externalGroup, detail: { issuer: row.issuer } })
    await syncGroups(tx, { projectId })
  })
}
