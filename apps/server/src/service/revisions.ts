import { sql } from 'drizzle-orm'
import { assetRevision } from '../db/schema/index.js'
import type { Tx } from './context.js'

type AssetType = (typeof assetRevision.$inferInsert)['assetType']
export interface Freeze { assetId: string; hash: string; content: unknown }

/** 版番号の採番が重ならないよう、版を作る処理をプロジェクトごとに直列にする */
export const lockRevisions = (tx: Tx, projectId: string): Promise<unknown> => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('pws.revision:' || ${projectId}, 0))`)

/** 現在の内容を変更不可の版にする。同じ内容の版があれば使い回す。戻り値は assetId → 版のID */
export async function freeze(tx: Tx, projectId: string, userId: string, type: AssetType, items: readonly Freeze[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (let i = 0; i < items.length; i += 2000) {
    const chunk = JSON.stringify(items.slice(i, i + 2000).map((x) => ({ id: x.assetId, hash: x.hash, content: x.content })))
    const from = sql`jsonb_to_recordset(${chunk}::jsonb) as x(id uuid, hash text, content jsonb)`
    await tx.execute(sql`
      insert into asset_revision (project_id, asset_type, asset_id, revision, content_hash, content, created_by)
      select ${projectId}, ${type}, x.id, coalesce((select max(r.revision) from asset_revision r where r.asset_type = ${type} and r.asset_id = x.id), 0) + 1, x.hash, x.content, ${userId}
      from ${from} on conflict (asset_type, asset_id, content_hash) do nothing`)
    const { rows } = await tx.execute<{ asset_id: string; id: string }>(sql`
      select r.asset_id, r.id from asset_revision r join ${from} on r.asset_type = ${type} and r.asset_id = x.id and r.content_hash = x.hash`)
    for (const r of rows) out.set(r.asset_id, r.id)
  }
  return out
}
