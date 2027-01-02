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
    /** ログインに使う名前。一覧で見分けるための控えで、対応付けには使わない */
    name: text('name'),
    /** 最後のログインで得たグループ。対応表が変わったら、ここから所属を作り直す */
    groups: text('groups').array().notNull().default(sql`'{}'`),
    linkedBy: uuid('linked_by').references(() => appUser.id),
    lastLoginAt: at('last_login_at'),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.issuer, t.subject), index().on(t.userId)],
)

/** 認証には成功したが、まだ利用者に結び付いていない人。管理者が選んで結び付ける */
export const pendingIdentity = pgTable(
  'pending_identity',
  {
    id: id(),
    provider: identityProvider('provider').notNull(),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    name: text('name'),
    displayName: text('display_name').notNull(),
    email: text('email'),
    groups: text('groups').array().notNull().default(sql`'{}'`),
    createdAt: createdAt(),
    lastSeenAt: at('last_seen_at').notNull().defaultNow(),
  },
  (t) => [unique().on(t.issuer, t.subject)],
)

/** 外部の認証サーバーへ試す回数の制限。名前はハッシュだけを置く(誤ってパスワードを入力することがある) */
export const loginThrottle = pgTable('login_throttle', {
  key: text('key').primaryKey(),
  failedCount: integer('failed_count').notNull().default(0),
  lockedUntil: at('locked_until'),
  updatedAt: at('updated_at').notNull().defaultNow(),
})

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
  /** 証跡を残す日数。新しいプロジェクトは14日。NULL は消さない。結果と判定は、日数にかかわらず残す */
  evidenceDays: integer('evidence_days').default(14),
  createdAt: createdAt(),
  version: version(),
}, (t) => [check('project_evidence_days', sql`${t.evidenceDays} between 1 and 3650`)])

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

/** notify: 通知と環境の状態の登録だけ。api: REST と MCP で資産と実行を扱う */
export const tokenScope = pgEnum('token_scope', ['notify', 'api'])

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
    scope: tokenScope('scope').notNull().default('notify'),
    role: projectRole('role').notNull(),
    expiresAt: at('expires_at').notNull(),
    revokedAt: at('revoked_at'),
    lastUsedAt: at('last_used_at'),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.projectId, t.userId), check('api_token_expiry', sql`${t.expiresAt} > ${t.createdAt}`)],
)
