import { AUDIT_CHANNELS, auditActionName, exportCell, toCsv } from '@pws/shared'
import { type SQL, sql } from 'drizzle-orm'
import { audit, type Ctx, type Queryable, requireRole, requireSystemAdmin } from './context.js'
import { AppError } from './errors.js'

export interface AuditFilter { from?: string | undefined; to?: string | undefined; actorId?: string | undefined; action?: string | undefined; outcome?: 'success' | 'failure' | undefined }
export type AuditItem = {
  id: string; at: string; action: string; outcome: string; channel: string; actor: string | null; loginName: string | null; token: string | null
  targetType: string | null; targetId: string | null; target: string | null; project: string | null; requestId: string | null; detail: unknown
}
const UUID = '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
export const MAX_AUDIT_CSV = 100_000

/** projectId=null は、システム全体の操作と、どのプロジェクトでも起きる管理の操作 */
async function authorize({ db, actor }: Ctx, projectId: string | null): Promise<void> {
  if (projectId === null) requireSystemAdmin(actor)
  else await requireRole(db, actor, projectId, 'admin')
}
const scope = (projectId: string | null): SQL =>
  projectId === null ? sql`(l.project_id is null or l.action like 'member.%' or l.action like 'project.%' or l.action like 'group_mapping.%')` : sql`l.project_id = ${projectId}`

/** 名前は今のもの。消した対象は番号だけになる */
const TARGETS = [
  ['user', 'app_user', 'display_name'], ['spec', 'test_spec', 'name'], ['environment', 'environment', 'name'], ['plan', 'test_plan', 'name'], ['suite', 'test_suite', 'name'], ['project', 'project', 'name'],
  ['shared_data', 'shared_data_set', 'name'], ['api_token', 'api_token', 'name'], ['system', 'target_system', 'name'], ['calendar', 'business_calendar', 'name'], ['operation', 'operation', 'summary'],
] as const

async function select(db: Queryable, projectId: string | null, f: AuditFilter, limit: number, cursor?: { at: string; id: string }): Promise<AuditItem[]> {
  const name = sql.join(TARGETS.map(([type, table, column]) => sql`when ${type} then (select ${sql.identifier(column)} from ${sql.identifier(table)} where id = l.target_uuid)`), sql` `)
  const { rows } = await db.execute<AuditItem>(sql`
    select l.id, to_char(l.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at, l.action, l.outcome, l.channel, u.display_name as actor, coalesce(k.login_name, (select i.name from user_identity i where i.user_id = u.id limit 1)) as "loginName",
      t.name as token, l.target_type as "targetType", l.target_id as "targetId", case l.target_type ${name} end as target, p.name as project, l.request_id as "requestId", l.detail
    from (
      select l.*, case when l.target_id ~ ${UUID} then l.target_id::uuid end as target_uuid from audit_log l where ${scope(projectId)}
        ${f.from ? sql`and l.at >= ${f.from}::timestamptz` : sql``} ${f.to ? sql`and l.at < ${f.to}::timestamptz` : sql``}
        ${f.actorId ? sql`and l.actor_id = ${f.actorId}` : sql``} ${f.action ? sql`and l.action = ${f.action}` : sql``} ${f.outcome ? sql`and l.outcome = ${f.outcome}` : sql``}
        ${cursor ? sql`and (l.at, l.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : sql``}
      order by l.at desc nulls last, l.id desc limit ${limit}) l
    left join app_user u on u.id = l.actor_id left join local_credential k on k.user_id = u.id left join api_token t on t.id = l.token_id left join project p on p.id = l.project_id
    order by l.at desc, l.id desc`)
  return rows
}

export async function listAudit(ctx: Ctx, projectId: string | null, q: AuditFilter & { limit: number; cursor?: string | undefined }): Promise<{ items: AuditItem[]; nextCursor: string | null }> {
  await authorize(ctx, projectId)
  const [, at, id] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(q.cursor ?? '') ?? []
  // 2月30日のような日付は、読み替えずに拒む
  if (q.cursor && (!at || at.startsWith('0000') || Number.isNaN(Date.parse(at)) || new Date(at).toISOString().slice(0, 19) !== at.slice(0, 19))) throw new AppError('VALIDATION_FAILED', '続きの位置が正しくありません')
  const rows = await select(ctx.db, projectId, q, q.limit + 1, at && id ? { at, id } : undefined)
  const last = rows[q.limit - 1]
  return { items: rows.slice(0, q.limit), nextCursor: rows.length > q.limit ? `${last!.at}_${last!.id}` : null }
}

/** 記録に出てくる人。辞めた人も選べるよう、所属ではなく記録から探す */
export async function listAuditActors(ctx: Ctx, projectId: string | null): Promise<{ id: string; name: string }[]> {
  await authorize(ctx, projectId)
  const { rows } = await ctx.db.execute<{ id: string; name: string }>(sql`select u.id, u.display_name as name from app_user u where exists (select 1 from audit_log l where l.actor_id = u.id and ${scope(projectId)}) order by u.display_name, u.id`)
  return rows
}

const OUTCOMES: Record<string, string> = { success: '成功', failure: '失敗' }
export async function exportAudit(ctx: Ctx, projectId: string | null, filter: AuditFilter): Promise<string> {
  await authorize(ctx, projectId)
  return ctx.db.transaction(async (tx) => {
    const rows = await select(tx, projectId, filter, MAX_AUDIT_CSV + 1)
    if (rows.length > MAX_AUDIT_CSV) throw new AppError('VALIDATION_FAILED', `${MAX_AUDIT_CSV.toLocaleString()}件を超えています。期間を短くしてください`)
    await audit(tx, ctx.actor, { action: 'audit.export', ...(projectId && { projectId }), detail: { rows: rows.length, ...filter } })
    const text = (v: string | null): string => exportCell({ k: 'text', v: v ?? '' }, { type: 'text', plain: true })
    return toCsv([
      ['日時（UTC）', '操作した人', 'ログイン名', '経路', 'APIトークン', 'プロジェクト', '操作', '操作の種類', '結果', '対象の種類', '対象', '対象のID', '問い合わせ番号', '詳細'],
      ...rows.map((r) => [r.at, r.actor, r.loginName, AUDIT_CHANNELS[r.channel as keyof typeof AUDIT_CHANNELS] ?? r.channel, r.token, r.project, auditActionName(r.action), r.action, OUTCOMES[r.outcome] ?? r.outcome, r.targetType, r.target, r.targetId, r.requestId, r.detail === null ? null : JSON.stringify(r.detail)].map(text)),
    ])
  })
}
