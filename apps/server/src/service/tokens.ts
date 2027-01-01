import { hasRole, type ProjectRole } from '@pws/shared'
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { createHash, randomBytes } from 'node:crypto'
import type { Db } from '../db/client.js'
import { apiToken, appUser } from '../db/schema/index.js'
import { type Actor, audit, type Ctx, requireRole } from './context.js'
import { AppError, notFound } from './errors.js'

const PREFIX = 'pws_'
const hash = (token: string): string => createHash('sha256').update(token).digest('hex')
export const TOKEN_MAX_DAYS = 365
export type TokenView = { id: string; name: string; tokenPrefix: string; role: ProjectRole; owner: string; expiresAt: Date; revokedAt: Date | null; lastUsedAt: Date | null; createdAt: Date }

export async function listTokens({ db, actor }: Ctx, projectId: string): Promise<TokenView[]> {
  await requireRole(db, actor, projectId, 'admin')
  const t = apiToken
  return db.select({ id: t.id, name: t.name, tokenPrefix: t.tokenPrefix, role: t.role, owner: appUser.displayName, expiresAt: t.expiresAt, revokedAt: t.revokedAt, lastUsedAt: t.lastUsedAt, createdAt: t.createdAt })
    .from(t).innerJoin(appUser, eq(appUser.id, t.userId)).where(eq(t.projectId, projectId)).orderBy(desc(t.createdAt)).limit(200)
}

/** 本文は、作成した直後の1回だけ返す。保存するのはハッシュだけ */
export async function createToken({ db, actor }: Ctx, projectId: string, input: { name: string; role: ProjectRole; days: number }): Promise<{ id: string; token: string }> {
  const own = await requireRole(db, actor, projectId, 'admin')
  if (!hasRole(own, input.role)) throw new AppError('FORBIDDEN', '自分より強い権限は付けられません')
  const token = `${PREFIX}${randomBytes(32).toString('base64url')}`
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(apiToken).values({ projectId, userId: actor.userId, name: input.name, role: input.role, tokenPrefix: token.slice(0, 10), tokenHash: hash(token), expiresAt: new Date(Date.now() + input.days * 86_400_000) }).returning({ id: apiToken.id })
    await audit(tx, actor, { action: 'token.create', projectId, targetType: 'api_token', targetId: row!.id, detail: input })
    return { id: row!.id, token }
  })
}

export async function revokeToken({ db, actor }: Ctx, projectId: string, id: string): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await db.transaction(async (tx) => {
    const rows = await tx.update(apiToken).set({ revokedAt: sql`coalesce(${apiToken.revokedAt}, now())` }).where(and(eq(apiToken.projectId, projectId), eq(apiToken.id, id))).returning({ id: apiToken.id })
    if (rows.length === 0) throw notFound()
    await audit(tx, actor, { action: 'token.revoke', projectId, targetType: 'api_token', targetId: id })
  })
}

/** 失効・期限切れ・発行者の無効化は、区別せずに拒む */
export async function resolveToken(db: Db, requestId: string, token: string): Promise<Actor | undefined> {
  if (!token.startsWith(PREFIX)) return undefined
  const t = apiToken
  const [row] = await db.select({ id: t.id, userId: t.userId, projectId: t.projectId, role: t.role }).from(t).innerJoin(appUser, eq(appUser.id, t.userId))
    .where(and(eq(t.tokenHash, hash(token)), isNull(t.revokedAt), gt(t.expiresAt, new Date()), isNull(appUser.disabledAt)))
  if (!row) return undefined
  // 使うたびに書き込まない
  await db.update(t).set({ lastUsedAt: new Date() }).where(and(eq(t.id, row.id), or(isNull(t.lastUsedAt), lt(t.lastUsedAt, new Date(Date.now() - 60_000)))))
  return { userId: row.userId, isSystemAdmin: false, channel: 'api', requestId, token: { id: row.id, projectId: row.projectId, role: row.role } }
}
