import { and, eq, isNotNull, sql } from 'drizzle-orm'
import type { ArtifactStore } from '../artifact-store.js'
import type { Db } from '../db/client.js'
import { apiToken, artifact, project, userSession } from '../db/schema/index.js'
import { audit } from './context.js'

const DAY = 86_400_000

export interface Restored { paused: number; failed: number; sessions: number; retention: { project: string; days: number }[]; tokens: { project: string; name: string; prefix: string; owner: string }[] }
/**
 * DBをバックアップから戻した直後に、Web と Worker を起動する前に1回だけ行う。
 * 戻したDBは、その後に外部へ送った操作を知らない。終わっていない実行を全て中断し、人が確かめるまで何も送らない。
 */
export async function afterRestore(db: Db): Promise<Restored> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select 1 from execution_attempt where finished_at is null order by id for update`)
    const { rows: affected } = await tx.execute<{ id: string; n: number }>(sql`
      with a as (
        update execution_attempt a set intent = 'PAUSE', restored_at = now(), version = a.version + 1,
          status = (case when exists (select 1 from step_execution s where s.attempt_id = a.id and s.status in ('SUBMITTING', 'RUNNING')) then 'PAUSING' else 'PAUSED' end)::attempt_status
        where a.finished_at is null and a.intent <> 'CANCEL' returning a.project_id)
      select project_id as id, count(*)::int as n from a group by 1`)
    // エラーで終わった試行も、バックアップの後に工程をやり直して、先へ進んだかもしれない。やり直す前に確かめてもらう
    const failed = (await tx.execute(sql`
      update execution_attempt a set restored_at = now(), version = a.version + 1 from execution e
      where e.id = a.execution_id and e.attempt_count = a.attempt_no and a.finished_at is not null and exists (select 1 from step_execution s where s.attempt_id = a.id and s.status = 'ERROR')`)).rowCount ?? 0
    // 「期限が来ても残す」の指定と保持期間の変更も、戻っている。決め直すまで、証跡を消さない
    const retention = (await tx.execute<{ project: string; days: number }>(sql`
      with old as (select id, name, evidence_days from project where evidence_days is not null for update), x as (update project p set evidence_days = null, version = p.version + 1 from old where old.id = p.id)
      select name as project, evidence_days as days from old order by name`)).rows
    // バックアップの時点で有効だったログインを、全て無効にする。その後にログアウトや無効化をしたものも戻っているため
    const sessions = (await tx.delete(userSession).returning({ id: userSession.userId })).length
    const { rows: tokens } = await tx.execute<Restored['tokens'][number]>(sql`
      select p.name as project, t.name, t.token_prefix as prefix, u.display_name as owner from ${apiToken} t join ${project} p on p.id = t.project_id join app_user u on u.id = t.user_id
      where t.revoked_at is null and t.expires_at > now() order by p.name, t.name`)
    for (const r of affected) await audit(tx, { channel: 'cli' }, { action: 'system.restored', projectId: r.id, targetType: 'project', targetId: r.id, detail: { paused: r.n } })
    await audit(tx, { channel: 'cli' }, { action: 'system.restored', targetType: 'system', detail: { sessions, activeTokens: tokens.length, retention } })
    return { paused: affected.reduce((n, r) => n + r.n, 0), failed, sessions, retention, tokens }
  })
}

export interface ArtifactCheck { available: number; missing: number; /** 前に「取得できない」とした後、見つかったもの */ found: number; orphans: number; orphanBytes: number }
/** 保存先の取り違えや、つながっていないことが疑われる */
export class StorageSuspect extends Error {}
/**
 * 証跡の記録とファイルを突き合わせる。fix のとき、ファイルのない記録を「取得できない」に変え、記録のないファイルを消す。
 * 保存先を間違えて実行しても、正しい保存先でやり直せば元に戻るよう、記録には元の場所を残す。
 * 保存してから記録するまでの間のファイルを消さないよう、1日以内のものは数えない。
 */
export async function checkArtifacts(db: Db, store: ArtifactStore, { fix = false, force = false } = {}): Promise<ArtifactCheck> {
  await store.check()
  const result: ArtifactCheck = { available: 0, missing: 0, found: 0, orphans: 0, orphanBytes: 0 }
  const missing = new Map<string, string[]>()
  const found: string[] = []
  const known = new Set<string>()
  for (const r of await db.select({ id: artifact.id, projectId: artifact.projectId, key: artifact.storageKey, status: artifact.status }).from(artifact).where(isNotNull(artifact.storageKey))) {
    known.add(r.key!)
    const exists = await store.exists(r.key!)
    if (r.status === 'available') {
      if (exists) result.available++
      else { result.missing++; missing.set(r.projectId, [...(missing.get(r.projectId) ?? []), r.id]) }
    } else if (exists) { result.found++; found.push(r.id) }
  }
  const orphans: string[] = []
  for await (const f of store.files()) {
    if (known.has(f.key) || Date.now() - f.modifiedAt.getTime() < DAY) continue
    orphans.push(f.key); result.orphans++; result.orphanBytes += f.sizeBytes
  }
  if (!fix) return result
  if (!force && (result.missing > result.available || result.orphans > known.size)) throw new StorageSuspect(`記録 ${known.size} 個のうち ${result.missing} 個のファイルがなく、記録のないファイルが ${result.orphans} 個あります`)
  if (found.length > 0) await db.update(artifact).set({ status: 'available', statusReason: null }).where(and(eq(artifact.status, 'unavailable'), sql`${artifact.id} = any(${sql.param(found)}::uuid[])`))
  for (const [projectId, ids] of missing) {
    await db.transaction(async (tx) => {
      await tx.update(artifact).set({ status: 'unavailable', statusReason: '保存したファイルが見つかりません（復元の後の照合）' }).where(and(eq(artifact.status, 'available'), sql`${artifact.id} = any(${sql.param(ids)}::uuid[])`))
      await audit(tx, { channel: 'cli' }, { action: 'artifact.reconcile', projectId, targetType: 'project', targetId: projectId, detail: { missing: ids.length } })
    })
  }
  for (const key of orphans) {
    // 調べている間に記録されたものは残す
    if ((await db.$count(artifact, eq(artifact.storageKey, key))) === 0) await store.remove(key)
  }
  return result
}
