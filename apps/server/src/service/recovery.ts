import { and, eq, sql } from 'drizzle-orm'
import type { ArtifactStore } from '../artifact-store.js'
import type { Db } from '../db/client.js'
import { apiToken, artifact, project, userSession } from '../db/schema/index.js'
import { audit } from './context.js'

export const RESTORED = 'バックアップから復元しました。この工程は、復元した時点の後に送られた可能性があります。業務画面で登録の有無を確かめてから、再開するか取り消してください'
const DAY = 86_400_000

export interface Restored { paused: number; sessions: number; tokens: { project: string; name: string; prefix: string; owner: string }[] }
/**
 * DBをバックアップから戻した直後に、Web と Worker を起動する前に1回だけ行う。
 * 戻したDBは、その後に外部へ送った操作を知らない。終わっていない実行を全て中断し、人が確かめるまで何も送らない。
 */
export async function afterRestore(db: Db): Promise<Restored> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select 1 from execution_attempt where finished_at is null order by id for update`)
    const { rows: affected } = await tx.execute<{ id: string; n: number }>(sql`
      with a as (
        update execution_attempt a set intent = 'PAUSE', version = a.version + 1,
          status = (case when exists (select 1 from step_execution s where s.attempt_id = a.id and s.status in ('SUBMITTING', 'RUNNING')) then 'PAUSING' else 'PAUSED' end)::attempt_status
        where a.finished_at is null and a.intent <> 'CANCEL' returning a.id, a.project_id),
      s as (update step_execution s set reason = ${RESTORED} from a where s.attempt_id = a.id and s.status = 'READY' and s.side_effect <> 'read')
      select project_id as id, count(*)::int as n from a group by 1`)
    // バックアップの時点で有効だったログインを、全て無効にする。その後にログアウトや無効化をしたものも戻っているため
    const sessions = (await tx.delete(userSession).returning({ id: userSession.userId })).length
    const { rows: tokens } = await tx.execute<Restored['tokens'][number]>(sql`
      select p.name as project, t.name, t.token_prefix as prefix, u.display_name as owner from ${apiToken} t join ${project} p on p.id = t.project_id join app_user u on u.id = t.user_id
      where t.revoked_at is null and t.expires_at > now() order by p.name, t.name`)
    for (const r of affected) await audit(tx, { channel: 'cli' }, { action: 'system.restored', projectId: r.id, targetType: 'project', targetId: r.id, detail: { paused: r.n } })
    await audit(tx, { channel: 'cli' }, { action: 'system.restored', targetType: 'system', detail: { sessions, activeTokens: tokens.length } })
    return { paused: affected.reduce((n, r) => n + r.n, 0), sessions, tokens }
  })
}

export interface ArtifactCheck { available: number; missing: number; orphans: number; orphanBytes: number }
/**
 * 証跡の記録とファイルを突き合わせる。fix のとき、ファイルのない記録を「取得できない」に変え、記録のないファイルを消す。
 * 保存してから記録するまでの間のファイルを消さないよう、1日以内のものは数えない。
 */
export async function checkArtifacts(db: Db, store: ArtifactStore, fix: boolean): Promise<ArtifactCheck> {
  const result: ArtifactCheck = { available: 0, missing: 0, orphans: 0, orphanBytes: 0 }
  const missing = new Map<string, string[]>()
  const known = new Set<string>()
  for (const r of await db.select({ id: artifact.id, projectId: artifact.projectId, key: artifact.storageKey }).from(artifact).where(eq(artifact.status, 'available'))) {
    known.add(r.key!)
    if (await store.exists(r.key!)) result.available++
    else { result.missing++; missing.set(r.projectId, [...(missing.get(r.projectId) ?? []), r.id]) }
  }
  const orphans: string[] = []
  for await (const f of store.files()) {
    if (known.has(f.key) || Date.now() - f.modifiedAt.getTime() < DAY) continue
    orphans.push(f.key); result.orphans++; result.orphanBytes += f.sizeBytes
  }
  if (!fix) return result
  for (const [projectId, ids] of missing) {
    await db.transaction(async (tx) => {
      await tx.update(artifact).set({ status: 'unavailable', statusReason: '保存したファイルが見つかりません（復元の後の照合）', storageKey: null }).where(and(eq(artifact.status, 'available'), sql`${artifact.id} = any(${sql.param(ids)}::uuid[])`))
      await audit(tx, { channel: 'cli' }, { action: 'artifact.reconcile', projectId, targetType: 'project', targetId: projectId, detail: { missing: ids.length } })
    })
  }
  for (const key of orphans) {
    // 調べている間に記録されたものは残す
    if ((await db.$count(artifact, eq(artifact.storageKey, key))) === 0) await store.remove(key)
  }
  return result
}
