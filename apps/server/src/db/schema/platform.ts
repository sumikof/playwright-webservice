import { index, pgEnum, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core'
import { at, createdAt, id, json } from './common.js'
import { apiToken, appUser, project } from './identity.js'

/** 監査ログ(追記のみ)。秘密値は入れない */
export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    at: at('at').notNull().defaultNow(),
    projectId: uuid('project_id').references(() => project.id),
    actorId: uuid('actor_id').references(() => appUser.id),
    tokenId: uuid('token_id').references(() => apiToken.id),
    channel: text('channel').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    outcome: text('outcome').notNull(),
    requestId: text('request_id'),
    detail: json('detail'),
  },
  (t) => [index().on(t.projectId, t.at.desc()), index().on(t.actorId, t.at.desc()), index().on(t.at.desc())],
)

export const importStatus = pgEnum('import_status', ['previewed', 'applied', 'discarded', 'expired'])

/** 取込の差分プレビュー。適用時に対象の版が変わっていれば競合として止める */
export const importJob = pgTable('import_job', {
  id: id(),
  projectId: uuid('project_id').notNull().references(() => project.id),
  format: text('format').notNull(),
  status: importStatus('status').notNull().default('previewed'),
  plan: json('plan').notNull(),
  createdBy: uuid('created_by').notNull().references(() => appUser.id),
  createdAt: createdAt(),
  appliedAt: at('applied_at'),
  expiresAt: at('expires_at').notNull(),
})

/** 更新APIの再送対策。同じキーには最初の応答を返す */
export const idempotencyRecord = pgTable(
  'idempotency_record',
  {
    userId: uuid('user_id').notNull().references(() => appUser.id),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: text('status').notNull(),
    response: json('response'),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] }), index().on(t.expiresAt)],
)

/** 列・ペイン配置などの個人設定 */
export const userPreference = pgTable(
  'user_preference',
  {
    userId: uuid('user_id').notNull().references(() => appUser.id),
    scope: text('scope').notNull(),
    value: json('value').notNull(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.scope] })],
)
