import { CSV_MASK, hasRole, type ProjectRole, strongestRole, type Values } from '@pws/shared'
import { and, eq, isNull } from 'drizzle-orm'
import type { ArtifactStore } from '../artifact-store.js'
import type { Db } from '../db/client.js'
import { auditLog, project, projectMember } from '../db/schema/index.js'
import { AppError, notFound } from './errors.js'
import type { AuthSettings } from './external-auth.js'
import type { SecretBox } from './secret-box.js'

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
export type Queryable = Db | Tx

/** 工程を見に行くよう Worker へ知らせる。同じトランザクションで登録する。force は、次の確認時刻より先でも調べさせる */
export type Enqueue = (tx: Tx, stepIds: readonly string[], afterSeconds?: number, force?: boolean) => Promise<void>

/** 操作する人と経路。REST・MCP・Workerで共通に使う */
export interface Actor {
  userId: string
  isSystemAdmin: boolean
  channel: 'web' | 'cli' | 'worker' | 'api' | 'mcp'
  /** APIトークンで来た要求。1つのプロジェクトの中で、決めた権限まで使える */
  token?: { id: string; projectId: string; role: ProjectRole; scope: 'notify' | 'api' } | undefined
  requestId?: string
}

export interface Settings {
  /** 未設定なら秘密値を扱えない */
  secrets?: SecretBox | undefined
  /** 接続してよい playwright-api のホスト */
  allowedHosts: readonly string[]
  enqueue: Enqueue
  /** 省略時はローカル認証だけ */
  auth?: AuthSettings | undefined
  /** 利用者が開くURL。MCP で Origin を確かめるために使う */
  publicUrl?: string | undefined
  /** 未設定なら証跡を保存しない */
  artifacts?: ArtifactStore | undefined
}

/**
 * トランザクションの中から呼ばれ、外部への照会ができないことを表す。
 * 照会が必要になったら need に入れて中断し、呼び出し側が、取り消した後に照会してからやり直す。
 */
export interface Refresh { need?: ((db: Db) => Promise<void>) | undefined; done: boolean }

export interface Ctx {
  db: Db
  settings: Settings
  actor: Actor
  refresh?: Refresh | undefined
}

/**
 * プロジェクトの操作を認可する。所属していなければ、存在するかどうかを知らせず404にする。
 * システム管理者も、所属しない限り資産を見られない。
 */
export async function requireRole(db: Queryable, actor: Actor, projectId: string, required: ProjectRole): Promise<ProjectRole> {
  const rows = await db
    .select({ role: projectMember.role })
    .from(projectMember)
    .innerJoin(project, eq(project.id, projectMember.projectId))
    .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, actor.userId), isNull(project.archivedAt)))
  const role = strongestRole(rows.map((r) => r.role))
  if (!role || (actor.token && actor.token.projectId !== projectId)) throw notFound()
  // トークンの権限は、発行した人の現在の権限を超えない
  const limited = actor.token && hasRole(role, actor.token.role) ? actor.token.role : role
  // 接続先・秘密・所属などの管理者の操作は、トークンでは行えない
  const allowed = actor.token && limited === 'admin' ? 'designer' : limited
  if (!hasRole(allowed, required)) throw new AppError('FORBIDDEN', 'この操作を行う権限がありません')
  return allowed
}

/**
 * 機密の列の値を見られるのは、編集する設計者以上だけ。機密でないと分かっている列以外は伏せる
 * (列を消した後も値は残るため)。未設定・NULL・参照は、そのまま見せる。
 */
export const hideUnless = (visible: ReadonlySet<string>) => (values: Values): Values =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, visible.has(k) || v.k === 'unset' || v.k === 'null' || v.k === 'ref' ? v : { k: 'text', v: CSV_MASK }]))

export function requireSystemAdmin(actor: Actor): void {
  if (!actor.isSystemAdmin) throw new AppError('FORBIDDEN', 'この操作を行う権限がありません')
}

export interface AuditEntry {
  action: string
  projectId?: string
  targetType?: string
  targetId?: string
  outcome?: 'success' | 'failure'
  /** 秘密値を入れない */
  detail?: unknown
}

/** 変更と同じトランザクションで呼ぶ。監査を残せない変更は成立させない */
export async function audit(tx: Queryable, actor: Omit<Actor, 'userId' | 'isSystemAdmin'> & { userId?: string }, e: AuditEntry): Promise<void> {
  await tx.insert(auditLog).values({
    actorId: actor.userId, tokenId: actor.token?.id, channel: actor.channel, requestId: actor.requestId, action: e.action, projectId: e.projectId,
    targetType: e.targetType, targetId: e.targetId, outcome: e.outcome ?? 'success', detail: e.detail,
  })
}
