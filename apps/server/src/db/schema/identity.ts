import { sql } from 'drizzle-orm'
import { boolean, check, index, integer, pgEnum, pgTable, primaryKey, text, unique, uuid } from 'drizzle-orm/pg-core'
import { at, createdAt, id, version } from './common.js'

export const projectRole = pgEnum('project_role', ['admin', 'designer', 'executor', 'viewer'])
export const identityProvider = pgEnum('identity_provider', ['local', 'ldap', 'oidc'])

/** 内部ユーザー。権限・履歴は必ずこのIDに結び付ける。メールは識別に使わない */
export const appUser = pgTable('app_user', {
  id: id(),
  displayName: text('display_name').notNull(),
  email: text('email'),
  isSystemAdmin: boolean('is_system_admin').notNull().default(false),
  disabledAt: at('disabled_at'),
  createdAt: createdAt(),
  version: version(),
})

/** 外部ID。AD = ldap:<ドメイン>+objectGUID、OIDC = iss+sub。1ユーザーに複数を結び付けて移行・併用する */
export const userIdentity = pgTable(
  'user_identity',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => appUser.id),
    provider: identityProvider('provider').notNull(),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    linkedBy: uuid('linked_by').references(() => appUser.id),
    lastLoginAt: at('last_login_at'),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.issuer, t.subject), index().on(t.userId)],
)

export const localCredential = pgTable('local_credential', {
  userId: uuid('user_id').primaryKey().references(() => appUser.id),
  loginName: text('login_name').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  mustChange: boolean('must_change').notNull().default(false),
  failedCount: integer('failed_count').notNull().default(0),
  lockedUntil: at('locked_until'),
  changedAt: at('changed_at').notNull().defaultNow(),
})

/** Cookieの値はハッシュだけを保存する */
export const userSession = pgTable(
  'user_session',
  {
    tokenHash: text('token_hash').primaryKey(),
    userId: uuid('user_id').notNull().references(() => appUser.id),
    identityId: uuid('identity_id').references(() => userIdentity.id),
    csrfToken: text('csrf_token').notNull(),
    createdAt: createdAt(),
    lastSeenAt: at('last_seen_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [index().on(t.userId), index().on(t.expiresAt)],
)

export const project = pgTable('project', {
  id: id(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  archivedAt: at('archived_at'),
  createdAt: createdAt(),
  version: version(),
})

export const projectMember = pgTable(
  'project_member',
  {
    projectId: uuid('project_id').notNull().references(() => project.id),
    userId: uuid('user_id').notNull().references(() => appUser.id),
    role: projectRole('role').notNull(),
    /** ログイン時のグループ同期で付いた所属。手動の所属とは別に管理し、同期で消さない */
    viaGroup: boolean('via_group').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId, t.viaGroup] }), index().on(t.userId)],
)

export const groupMapping = pgTable(
  'group_mapping',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    issuer: text('issuer').notNull(),
    externalGroup: text('external_group').notNull(),
    role: projectRole('role').notNull(),
  },
  (t) => [unique().on(t.projectId, t.issuer, t.externalGroup)],
)

/** 有効権限 = min(トークンのrole, 発行者の現在のrole) */
export const apiToken = pgTable(
  'api_token',
  {
    id: id(),
    projectId: uuid('project_id').notNull().references(() => project.id),
    userId: uuid('user_id').notNull().references(() => appUser.id),
    name: text('name').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    role: projectRole('role').notNull(),
    expiresAt: at('expires_at').notNull(),
    revokedAt: at('revoked_at'),
    lastUsedAt: at('last_used_at'),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.projectId, t.userId), check('api_token_expiry', sql`${t.expiresAt} > ${t.createdAt}`)],
)
