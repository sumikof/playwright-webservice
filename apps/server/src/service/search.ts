import { sql } from 'drizzle-orm'
import { type Ctx, requireRole } from './context.js'
import { likePattern } from './users.js'

export const ASSET_TYPES = ['integration', 'scenario', 'procedure', 'case', 'sharedData', 'requirement', 'condition', 'suite', 'plan'] as const
export type AssetType = (typeof ASSET_TYPES)[number]
export type Found = { type: AssetType; id: string; code: string; name: string; /** ケースが属する仕様 */ specId: string | null }

/** コードと名前で、資産を横断して探す。機密を含みうるため、セルの値は探さない */
export async function searchAssets({ db, actor }: Ctx, projectId: string, input: { q: string; types?: readonly AssetType[] | undefined; limit: number; offset: number }): Promise<{ items: Found[]; nextCursor: number | null }> {
  await requireRole(db, actor, projectId, 'viewer')
  const like = likePattern(input.q)
  const plain = (type: AssetType, table: string, name: string, more = sql``) => sql`select ${type}::text as type, id, code, ${sql.identifier(name)} as name, null::uuid as spec_id from ${sql.identifier(table)} where project_id = ${projectId} ${more}`
  const { rows } = await db.execute<Found>(sql`
    select type, id, code, name, spec_id as "specId" from (
      select kind::text as type, id, code, name, null::uuid as spec_id from test_spec where project_id = ${projectId} and archived_at is null
      union all select 'case', c.id, c.code, c.name, c.spec_id from test_case c join test_spec s on s.id = c.spec_id where c.project_id = ${projectId} and c.deleted_at is null and s.archived_at is null
      union all ${plain('sharedData', 'shared_data_set', 'name', sql`and archived_at is null`)}
      union all ${plain('requirement', 'requirement', 'title')}
      union all ${plain('condition', 'test_condition', 'title')}
      union all ${plain('suite', 'test_suite', 'name', sql`and archived_at is null`)}
      union all ${plain('plan', 'test_plan', 'name')}
    ) a
    where (code ilike ${like} or name ilike ${like}) ${input.types ? sql`and type = any(${sql.param([...input.types])}::text[])` : sql``}
    order by lower(code) = lower(${input.q}) desc, array_position(${sql.param([...ASSET_TYPES])}::text[], type), code, id limit ${input.limit + 1} offset ${input.offset}`)
  return { items: rows.slice(0, input.limit), nextCursor: rows.length > input.limit ? input.offset + input.limit : null }
}
