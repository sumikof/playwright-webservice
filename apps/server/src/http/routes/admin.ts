import { createRoute, z } from '@hono/zod-openapi'
import { PROJECT_ROLES } from '@pws/shared'
import { createProject, listMembers, listProjects, memberCandidates, removeMember, setMember, updateProject } from '../../service/projects.js'
import { createUser, listUsers, resetPassword, updateUser } from '../../service/users.js'
import { type App, body, ctxOf, idParam, ifMatch, listOf, name, noContent, ok, projectParam, timestamp, uuid, versionOf } from '../kit.js'

const user = z
  .object({
    id: uuid, loginName: z.string().nullable(), displayName: z.string(), email: z.string().nullable(), isSystemAdmin: z.boolean(),
    disabledAt: timestamp.nullable(), version: z.number(),
    identities: z.array(z.object({ id: uuid, provider: z.enum(['ldap', 'oidc']), issuer: z.string(), subject: z.string(), name: z.string().nullable(), groups: z.array(z.string()), lastLoginAt: z.string().nullable() })),
  })
  .openapi('User')
const project = z.object({ id: uuid, code: z.string(), name: z.string(), archivedAt: timestamp.nullable(), version: z.number() }).openapi('Project')
const member = z
  .object({ userId: uuid, displayName: z.string(), loginName: z.string().nullable(), role: z.enum(PROJECT_ROLES), viaGroup: z.boolean(), disabled: z.boolean() })
  .openapi('Member')
const candidate = z.object({ id: uuid, displayName: z.string(), loginName: z.string().nullable() })
const memberParam = projectParam.extend({ userId: uuid })
const email = z.email('メールアドレスの形で入力してください').max(200)
const password = z.string().max(1000)

export function adminRoutes(app: App): void {
  app.openapi(createRoute({ method: 'get', path: '/api/v1/users', summary: '利用者の一覧', responses: ok(listOf(user)) }), async (c) =>
    c.json({ items: await listUsers(ctxOf(c)) }, 200),
  )
  app.openapi(
    createRoute({
      method: 'post', path: '/api/v1/users', summary: '利用者の作成',
      request: {
        body: body(
          z.object({
            loginName: z.string().regex(/^[\w.@-]{1,100}$/, '英数字と . _ - @ を使い、100文字以内で入力してください'),
            displayName: name, email: email.optional(), password, isSystemAdmin: z.boolean().optional(),
          }),
        ),
      },
      responses: ok(user),
    }),
    async (c) => c.json(await createUser(ctxOf(c), c.req.valid('json')), 200),
  )
  app.openapi(
    createRoute({
      method: 'patch', path: '/api/v1/users/{id}', summary: '利用者の変更・無効化',
      request: {
        params: idParam, headers: ifMatch,
        body: body(z.object({ displayName: name, email: email.nullable(), isSystemAdmin: z.boolean(), disabled: z.boolean() }).partial()),
      },
      responses: ok(user),
    }),
    async (c) => c.json(await updateUser(ctxOf(c), c.req.valid('param').id, versionOf(c.req.valid('header')), c.req.valid('json')), 200),
  )
  app.openapi(
    createRoute({
      method: 'post', path: '/api/v1/users/{id}/password', summary: 'パスワードの再設定',
      request: { params: idParam, body: body(z.object({ password })) }, responses: noContent,
    }),
    async (c) => {
      await resetPassword(ctxOf(c), c.req.valid('param').id, c.req.valid('json').password)
      return c.body(null, 204)
    },
  )

  app.openapi(createRoute({ method: 'get', path: '/api/v1/projects', summary: '全プロジェクトの一覧（管理用）', responses: ok(listOf(project)) }), async (c) =>
    c.json({ items: await listProjects(ctxOf(c)) }, 200),
  )
  app.openapi(
    createRoute({
      method: 'post', path: '/api/v1/projects', summary: 'プロジェクトの作成',
      request: {
        body: body(
          z.object({
            code: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, '英数字と _ - を使い、40文字以内で入力してください'), name,
            joinAsAdmin: z.boolean().default(false).openapi({ description: '自分をプロジェクト管理者にする' }),
          }),
        ),
      },
      responses: ok(project),
    }),
    async (c) => c.json(await createProject(ctxOf(c), c.req.valid('json')), 200),
  )
  app.openapi(
    createRoute({
      method: 'patch', path: '/api/v1/projects/{id}', summary: 'プロジェクトの変更・保管',
      request: { params: idParam, headers: ifMatch, body: body(z.object({ name, archived: z.boolean() }).partial()) }, responses: ok(project),
    }),
    async (c) => c.json(await updateProject(ctxOf(c), c.req.valid('param').id, versionOf(c.req.valid('header')), c.req.valid('json')), 200),
  )

  app.openapi(
    createRoute({ method: 'get', path: '/api/v1/projects/{pid}/members', summary: '所属の一覧', request: { params: projectParam }, responses: ok(listOf(member)) }),
    async (c) => c.json({ items: await listMembers(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(
    createRoute({
      method: 'get', path: '/api/v1/projects/{pid}/member-candidates', summary: '追加できる利用者の検索',
      request: { params: projectParam, query: z.object({ q: z.string().trim().min(1).max(100) }) }, responses: ok(listOf(candidate)),
    }),
    async (c) => c.json({ items: await memberCandidates(ctxOf(c), c.req.valid('param').pid, c.req.valid('query').q) }, 200),
  )
  app.openapi(
    createRoute({
      method: 'put', path: '/api/v1/projects/{pid}/members/{userId}', summary: '所属と役割の設定',
      request: { params: memberParam, body: body(z.object({ role: z.enum(PROJECT_ROLES) })) }, responses: noContent,
    }),
    async (c) => {
      const { pid, userId } = c.req.valid('param')
      await setMember(ctxOf(c), pid, userId, c.req.valid('json').role)
      return c.body(null, 204)
    },
  )
  app.openapi(
    createRoute({ method: 'delete', path: '/api/v1/projects/{pid}/members/{userId}', summary: '所属の解除', request: { params: memberParam }, responses: noContent }),
    async (c) => {
      const { pid, userId } = c.req.valid('param')
      await removeMember(ctxOf(c), pid, userId)
      return c.body(null, 204)
    },
  )
}
