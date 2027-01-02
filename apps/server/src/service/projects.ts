import { type ProjectRole, strongestRole } from '@pws/shared'
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm'
import { appUser, localCredential, project, projectMember, userIdentity, userPreference } from '../db/schema/index.js'
import { audit, type Ctx, requireRole, requireSystemAdmin } from './context.js'
import { AppError, conflict, notFound, uniqueOr } from './errors.js'
import { type MemberCandidate, searchCandidates, shownName } from './users.js'

export type ProjectView = { id: string; code: string; name: string; archivedAt: Date | null; version: number }
const columns = { id: project.id, code: project.code, name: project.name, archivedAt: project.archivedAt, version: project.version }

export interface Me {
  id: string
  displayName: string
  isSystemAdmin: boolean
  projects: { id: string; code: string; name: string; role: ProjectRole }[]
  preferences: Record<string, unknown>
  identities: { provider: 'local' | 'ldap' | 'oidc'; name: string | null }[]
}

export async function getMe({ db, actor }: Ctx): Promise<Me> {
  const [user] = await db.select({ displayName: appUser.displayName }).from(appUser).where(eq(appUser.id, actor.userId))
  const rows = await db
    .select({ id: project.id, code: project.code, name: project.name, role: projectMember.role })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(eq(projectMember.userId, actor.userId), isNull(project.archivedAt)))
    .orderBy(asc(project.name), asc(project.id))
  const projects = [...Map.groupBy(rows, (r) => r.id).values()].map((g) => ({ ...g[0]!, role: strongestRole(g.map((r) => r.role))! }))
  const prefs = await db.select().from(userPreference).where(eq(userPreference.userId, actor.userId))
  return {
    id: actor.userId, displayName: user!.displayName, isSystemAdmin: actor.isSystemAdmin, projects,
    identities: await db.select({ provider: userIdentity.provider, name: userIdentity.name }).from(userIdentity).where(eq(userIdentity.userId, actor.userId)),
    preferences: Object.fromEntries(prefs.map((p) => [p.scope, p.value])),
  }
}

const MAX_PREFERENCES = 500
export async function setPreference({ db, actor }: Ctx, scope: string, value: unknown): Promise<void> {
  const others = await db.$count(userPreference, and(eq(userPreference.userId, actor.userId), ne(userPreference.scope, scope)))
  if (others >= MAX_PREFERENCES) throw new AppError('VALIDATION_FAILED', '個人設定が多すぎます')
  await db
    .insert(userPreference)
    .values({ userId: actor.userId, scope, value })
    .onConflictDoUpdate({ target: [userPreference.userId, userPreference.scope], set: { value, updatedAt: new Date() } })
}

/** 全プロジェクトの管理用。通常の利用者には所属するものを me で返す */
export async function listProjects({ db, actor }: Ctx): Promise<ProjectView[]> {
  requireSystemAdmin(actor)
  return db.select(columns).from(project).orderBy(asc(project.code))
}

export async function createProject({ db, actor }: Ctx, input: { code: string; name: string; joinAsAdmin: boolean }): Promise<ProjectView> {
  requireSystemAdmin(actor)
  return uniqueOr(
    db.transaction(async (tx) => {
      const [row] = await tx.insert(project).values({ code: input.code, name: input.name }).returning(columns)
      const projectId = row!.id
      await audit(tx, actor, { action: 'project.create', projectId, targetType: 'project', targetId: projectId, detail: { code: input.code } })
      if (input.joinAsAdmin) {
        await tx.insert(projectMember).values({ projectId, userId: actor.userId, role: 'admin' })
        await audit(tx, actor, { action: 'member.set', projectId, targetType: 'user', targetId: actor.userId, detail: { role: 'admin' } })
      }
      return row!
    }),
    'code', '同じコードがすでに使われています',
  )
}

export async function updateProject(
  { db, actor }: Ctx, id: string, version: number, patch: { name?: string | undefined; archived?: boolean | undefined },
): Promise<ProjectView> {
  requireSystemAdmin(actor)
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(project)
      .set({
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.archived !== undefined && { archivedAt: patch.archived ? new Date() : null }),
        version: sql`${project.version} + 1`,
      })
      .where(and(eq(project.id, id), eq(project.version, version)))
      .returning(columns)
    if (!row) {
      const [current] = await tx.select(columns).from(project).where(eq(project.id, id))
      throw current ? conflict(current) : notFound()
    }
    await audit(tx, actor, { action: 'project.update', projectId: id, targetType: 'project', targetId: id, detail: patch })
    return row
  })
}

export type MemberView = { userId: string; displayName: string; loginName: string | null; role: ProjectRole; viaGroup: boolean; disabled: boolean }

/** 所属の管理は、プロジェクト管理者のほかシステム管理者にも許す(最初の管理者を決めるため) */
export async function requireMemberAdmin({ db, actor }: Ctx, projectId: string): Promise<void> {
  if (!actor.isSystemAdmin) {
    await requireRole(db, actor, projectId, 'admin')
    return
  }
  const [row] = await db.select({ id: project.id }).from(project).where(eq(project.id, projectId))
  if (!row) throw notFound()
}

export async function listMembers(ctx: Ctx, projectId: string): Promise<MemberView[]> {
  await requireMemberAdmin(ctx, projectId)
  return ctx.db
    .select({
      userId: projectMember.userId, displayName: appUser.displayName, loginName: shownName, role: projectMember.role,
      viaGroup: projectMember.viaGroup, disabled: sql<boolean>`${appUser.disabledAt} is not null`,
    })
    .from(projectMember)
    .innerJoin(appUser, eq(appUser.id, projectMember.userId))
    .leftJoin(localCredential, eq(localCredential.userId, appUser.id))
    .where(eq(projectMember.projectId, projectId))
    .orderBy(asc(appUser.displayName), asc(projectMember.userId))
}

export async function memberCandidates(ctx: Ctx, projectId: string, q: string): Promise<MemberCandidate[]> {
  await requireMemberAdmin(ctx, projectId)
  return searchCandidates(ctx.db, projectId, q)
}

export async function setMember(ctx: Ctx, projectId: string, userId: string, role: ProjectRole): Promise<void> {
  await requireMemberAdmin(ctx, projectId)
  await ctx.db.transaction(async (tx) => {
    const [user] = await tx.select({ id: appUser.id }).from(appUser).where(and(eq(appUser.id, userId), isNull(appUser.disabledAt)))
    if (!user) throw notFound()
    await tx
      .insert(projectMember)
      .values({ projectId, userId, role })
      .onConflictDoUpdate({ target: [projectMember.projectId, projectMember.userId, projectMember.viaGroup], set: { role } })
    await audit(tx, ctx.actor, { action: 'member.set', projectId, targetType: 'user', targetId: userId, detail: { role } })
  })
}

export async function removeMember(ctx: Ctx, projectId: string, userId: string): Promise<void> {
  await requireMemberAdmin(ctx, projectId)
  await ctx.db.transaction(async (tx) => {
    const rows = await tx
      .delete(projectMember)
      .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, userId), eq(projectMember.viaGroup, false)))
      .returning({ userId: projectMember.userId })
    if (rows.length === 0) throw notFound()
    await audit(tx, ctx.actor, { action: 'member.remove', projectId, targetType: 'user', targetId: userId })
  })
}
