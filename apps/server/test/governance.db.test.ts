import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileArtifactStore } from '../src/artifact-store.js'
import { createLogger } from '../src/logger.js'
import { cleanRecords, expireEvidence, startHousekeeping } from '../src/service/retention.js'
import { PASSWORD } from './harness.js'
import { column, createScenarioWorld, num, ref, type ScenarioWorld, text } from './scenario-fixture.js'

const quiet = createLogger('silent', 'test')
let w: ScenarioWorld
let root: string
let store: FileArtifactStore
beforeAll(async () => {
  w = await createScenarioWorld()
  root = await mkdtemp(join(tmpdir(), 'pws-'))
  store = new FileArtifactStore(root)
})
afterAll(async () => { await w.close(); await rm(root, { recursive: true }) })

describe('監査', () => {
  it('存在しない日付は、誤りとして返す', async () => {
    const { p } = await w.setup()
    for (const q of [`cursor=2026-02-30T00:00:00.000000Z_${randomUUID()}`, `cursor=0000-01-01T00:00:00.000000Z_${randomUUID()}`, 'from=0000-01-01T00:00:00Z', 'cursor=x']) expect((await p.admin.get(`${p.base}/audit?${q}`)).status, q).toBe(400)
    expect((await p.viewer.get(`${p.base}/search?q=%00a`)).status).toBe(400)
  })
  it('件数が多くても、新しい順の索引を使う', async () => {
    const plan = await w.t.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`)
      return JSON.stringify((await tx.execute(sql`explain select * from audit_log l order by l.at desc nulls last, l.id desc limit 10`)).rows)
    })
    expect(plan).toContain('audit_log_at_index')
  })
  it('管理者だけが、自分のプロジェクトの記録を絞り込んで見られる', async () => {
    const [{ p, envId }, other] = [await w.setup(), await w.setup()]
    await p.admin.put(`${p.base}/secrets/api-key`, { value: 'top-secret-value' })
    for (const who of [p.viewer, p.executor, p.designer]) expect((await who.get(`${p.base}/audit`)).status).toBe(403)
    for (const who of [p.outsider, other.p.admin]) expect((await who.get(`${p.base}/audit`)).status).toBe(404)
    const all = (await p.admin.get(`${p.base}/audit?limit=500`)).body
    expect(all.items.length).toBeGreaterThan(4)
    expect(all.items.every((x: { project: string }) => x.project === '販売管理')).toBe(true)
    expect(JSON.stringify(all)).not.toContain(other.envId)
    expect(JSON.stringify(all)).not.toContain('top-secret-value')
    expect(all.items.find((x: { action: string }) => x.action === 'environment.create')).toMatchObject({ actor: expect.stringContaining('利用者'), loginName: p.admin.loginName, channel: 'web', outcome: 'success', targetId: envId, target: 'ST' })

    const mine = (await p.admin.get(`${p.base}/audit?actorId=${p.designer.userId}`)).body.items
    expect(mine.map((x: { action: string }) => x.action)).toEqual(['operation.sync'])
    expect((await p.admin.get(`${p.base}/audit?action=secret.set`)).body.items).toHaveLength(1)
    expect((await p.admin.get(`${p.base}/audit?to=${new Date(Date.now() - 60_000).toISOString()}`)).body.items).toEqual([])
    expect((await p.admin.get(`${p.base}/audit?from=${new Date(Date.now() - 60_000).toISOString()}&limit=500`)).body.items).toHaveLength(all.items.length)
    expect((await p.admin.get(`${p.base}/audit/actors`)).body.items.map((x: { id: string }) => x.id).sort()).toEqual([p.admin.userId, p.designer.userId].sort())
  })
  it('同じ時刻の記録があっても、続きを漏れも重なりもなく読める', async () => {
    const { p } = await w.setup()
    await w.sql(`insert into audit_log (project_id, channel, action, outcome, at) select $1, 'web', 'case.batch_update', 'success', now() - make_interval(secs => n / 10) from generate_series(1, 57) n`, [p.id])
    const ids: string[] = []
    let cursor = ''
    for (let n = 0; n < 20; n++) {
      const r = (await p.admin.get(`${p.base}/audit?action=case.batch_update&limit=10${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).body
      ids.push(...r.items.map((x: { id: string }) => x.id))
      if (!(cursor = r.nextCursor)) break
    }
    expect(ids).toHaveLength(57)
    expect(new Set(ids).size).toBe(57)
    expect((await p.admin.get(`${p.base}/audit?cursor=x`)).status).toBe(400)
    expect((await p.admin.get(`${p.base}/audit?cursor=2026-01-01_${'-'.repeat(36)}`)).status).toBe(400)
  })
  it('システム全体の記録は、システム管理者だけが見る。プロジェクトの資産の記録は混ぜない', async () => {
    const { p } = await w.setup()
    await p.outsider.raw('POST', '/api/v1/auth/login', { loginName: p.viewer.loginName, password: 'wrong' })
    await p.sysadmin.put(`${p.base}/members/${p.outsider.userId}`, { role: 'viewer' })
    for (const who of [p.admin, p.viewer]) expect((await who.get('/api/v1/audit')).status).toBe(403)
    const items = (await p.sysadmin.get('/api/v1/audit?limit=500')).body.items as { action: string; outcome: string; actor: string }[]
    expect(items.some((x) => x.action === 'auth.login' && x.outcome === 'failure')).toBe(true)
    expect(items.some((x) => x.action === 'member.set')).toBe(true)
    expect(items.some((x) => x.action.startsWith('environment.'))).toBe(false)
    expect((await p.sysadmin.get('/api/v1/audit?outcome=failure')).body.items.every((x: { outcome: string }) => x.outcome === 'failure')).toBe(true)
  })
  it('CSVは、表計算ソフトで式として動かない形で出し、出力したことも残す', async () => {
    const { p } = await w.setup()
    await p.admin.post(`${p.base}/environments`, { name: '=1+1' })
    const r = await p.admin.get(`${p.base}/audit/export?action=environment.create`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('text/csv')
    expect(r.body).toContain("'=1+1")
    expect(r.body).toContain('環境の追加')
    expect((await p.admin.get(`${p.base}/audit?action=audit.export`)).body.items).toMatchObject([{ detail: { rows: 2 } }])
    expect((await p.designer.get(`${p.base}/audit/export`)).status).toBe(403)
  })
})

describe('証跡の保持期間', () => {
  /** 実行を終え、証跡を1つ付ける */
  const world = async () => {
    const s = await w.setup()
    const spec = await s.spec('integration', [column('customer'), column('qty', { type: 'number' })], [{ key: 'order', name: '受注', kind: 'operation', operationId: s.op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty') }, assertions: [] }])
    const finished = async (daysAgo: number): Promise<{ attemptId: string; artifactId: string; caseId: string }> => {
      const caseId = await spec.addCase({ customer: text('C1'), qty: num('1') })
      expect((await spec.run([caseId])).status).toBe(200)
      await w.drain()
      const a = await spec.attempt(caseId)
      const artifactId = randomUUID()
      await store.put(`${s.p.id}/${artifactId}`, new Blob(['画像']).stream(), 1000)
      await w.sql(`insert into artifact (id, project_id, step_execution_id, kind, name, status, storage_key, content_type, size_bytes, sha256) values ($1, $2, $3, 'screenshot', 'a.png', 'available', $4, 'image/png', 6, 'x')`, [artifactId, s.p.id, a.steps[0].id, `${s.p.id}/${artifactId}`])
      await w.sql('update execution_attempt set finished_at = now() - make_interval(days => $2) where id = $1', [a.id, daysAgo])
      return { attemptId: a.id, artifactId, caseId }
    }
    const files = (): Promise<string[]> => readdir(join(root, s.p.id)).catch(() => [])
    return { ...s, spec, finished, files }
  }
  it('既定は14日。「消さない」にすると消さず、日数を決めると、期限を過ぎたものだけを消し、結果は残す', async () => {
    const { p, finished, files, spec } = await world()
    const [old, recent, kept] = [await finished(100), await finished(5), await finished(100)]
    expect((await p.admin.get(`${p.base}/retention`)).body).toMatchObject({ evidenceDays: 14, files: 3, bytes: 18 })
    expect((await p.admin.put(`${p.base}/retention`, { evidenceDays: null }, (await p.admin.get(`${p.base}/retention`)).body.version)).status).toBe(200)
    await expireEvidence(w.t.db, store, quiet)
    expect(await files()).toHaveLength(3)

    expect((await p.viewer.put(`${p.base}/attempts/${kept.attemptId}/keep-evidence`, { keep: true })).status).toBe(403)
    expect((await p.executor.put(`${p.base}/attempts/${kept.attemptId}/keep-evidence`, { keep: true })).status).toBe(204)
    expect((await p.admin.get(`${p.base}/retention/preview?days=30`)).body).toEqual({ files: 1, bytes: 6, attempts: 1 })
    const { version } = (await p.admin.get(`${p.base}/retention`)).body
    expect((await p.designer.put(`${p.base}/retention`, { evidenceDays: 30 }, version)).status).toBe(403)
    expect((await p.admin.put(`${p.base}/retention`, { evidenceDays: 0 }, version)).status).toBe(400)
    expect((await p.admin.put(`${p.base}/retention`, { evidenceDays: 30 }, version)).body).toMatchObject({ evidenceDays: 30 })
    expect((await p.admin.put(`${p.base}/retention`, { evidenceDays: 30 }, version)).status).toBe(409)
    const days = (await spec.attempt(recent.caseId)).evidenceExpiresAt
    expect(Math.round((Date.parse(days) - Date.now()) / 86_400_000)).toBe(25)
    expect(await spec.attempt(kept.caseId)).toMatchObject({ keepEvidence: true, evidenceExpiresAt: null })

    expect(await expireEvidence(w.t.db, store, quiet)).toBe(1)
    expect((await files()).sort()).toEqual([recent.artifactId, kept.artifactId].sort())
    const after = await spec.attempt(old.caseId)
    expect(after).toMatchObject({ status: 'COMPLETED', verdict: 'REVIEW' })
    expect(after.steps[0].output).not.toBeNull()
    expect(after.steps[0].artifacts).toMatchObject([{ status: 'expired', statusReason: '保持期間（30日）を過ぎたため削除しました' }])
    expect((await p.designer.get(`${p.base}/artifacts/${old.artifactId}/content`)).status).toBe(409)
    expect(await expireEvidence(w.t.db, store, quiet)).toBe(0)
    expect((await p.admin.get(`${p.base}/audit?action=artifact.expire`)).body.items).toMatchObject([{ channel: 'worker', actor: null, detail: { files: 1 } }])
  })
  it('動いている試行は消さない。ファイルを消した直後に止まっても、次の回に続きから行う', async () => {
    const { p, finished, files } = await world()
    const [running, stopped] = [await finished(100), await finished(100)]
    await w.sql('update project set evidence_days = 30 where id = $1', [p.id])
    await w.sql(`update execution_attempt set finished_at = null, status = 'RUNNING' where id = $1`, [running.attemptId])
    await store.remove(`${p.id}/${stopped.artifactId}`)
    // 復元の後に「取得できない」とした記録も、ファイルが残っていれば期限で消す
    const lost = await finished(100)
    await w.sql(`update artifact set status = 'unavailable', status_reason = 'x' where id = $1`, [lost.artifactId])
    expect(await expireEvidence(w.t.db, store, quiet)).toBe(2)
    expect(await files()).toEqual([running.artifactId])
  })
  it('ファイルを消せなければ、消したことにしない', async () => {
    const { p, finished } = await world()
    const a = await finished(100)
    await w.sql('update project set evidence_days = 30 where id = $1', [p.id])
    const broken = Object.assign(new FileArtifactStore(root), { remove: async () => { throw new Error('read-only') } })
    expect(await expireEvidence(w.t.db, broken, quiet)).toBe(0)
    expect((await w.sql('select status from artifact where id = $1', [a.artifactId]))[0].status).toBe('available')
    await expireEvidence(w.t.db, store, quiet)
  })
  it('消せないファイルがあっても、ほかは消して監査に残す。途中で保持期間を戻すと、残りは消さない', async () => {
    const { p, finished } = await world()
    const made: string[] = []
    for (let i = 0; i < 4; i++) made.push((await finished(100)).artifactId)
    const ids = made.sort()
    await w.sql('update project set evidence_days = 30 where id = $1', [p.id])
    const status = async () => (await w.sql('select status from artifact where project_id = $1 order by id', [p.id])).map((r) => r.status)
    const broken = Object.assign(new FileArtifactStore(root), { remove: async (key: string) => { if (key.endsWith(ids[0]!)) throw new Error('EACCES'); await store.remove(key) } })
    expect(await expireEvidence(w.t.db, broken, quiet)).toBe(3)
    expect(await status()).toEqual(['available', 'expired', 'expired', 'expired'])
    expect((await p.admin.get(`${p.base}/audit?action=artifact.expire`)).body.items).toMatchObject([{ detail: { files: 3 } }])

    // 1回の分を超える量。最初の回の間に「消さない」へ戻した要求は、その回が終わると効く
    await w.sql(`insert into artifact (id, project_id, step_execution_id, kind, name, status, storage_key, content_type, size_bytes, sha256)
      select gen_random_uuid(), project_id, step_execution_id, kind, 'n' || n, 'available', project_id || '/' || gen_random_uuid(), content_type, 1, 'x' from artifact, generate_series(1, 300) n where id = $1`, [ids[0]])
    let reverted: Promise<unknown> | undefined
    const reverting = Object.assign(new FileArtifactStore(root), { remove: async () => { if (!reverted) { reverted = w.sql('update project set evidence_days = null where id = $1', [p.id]); await new Promise((ok) => setTimeout(ok, 200)) } } })
    const removed = await expireEvidence(w.t.db, reverting, quiet)
    await reverted
    expect(removed).toBeGreaterThan(0)
    expect((await status()).filter((x) => x === 'available')).toHaveLength(301 - removed)
    expect(removed).toBeLessThan(301)
  })
  it('書きかけのファイルと期限切れの記録を片付け、他のものには触らない', async () => {
    const dir = randomUUID()
    const [part, fresh] = [`${randomUUID()}.1.part`, `${randomUUID()}.1.part`]
    await mkdir(join(root, dir)); await mkdir(join(root, 'lost+found'))
    for (const f of [join(dir, part), join(dir, fresh), join('lost+found', part)]) await writeFile(join(root, f), 'x')
    const old = new Date(Date.now() - 2 * 86_400_000)
    for (const f of [join(dir, part), join('lost+found', part)]) await utimes(join(root, f), old, old)
    const user = await w.h.user()
    await w.sql(`insert into idempotency_record (user_id, key, request_hash, status, expires_at) values ($1, 'old', 'x', 'done', now() - interval '2 days'), ($1, 'new', 'x', 'done', now() + interval '1 hour')`, [user.userId])
    const stop = startHousekeeping(w.t.db, store, createLogger('silent', 'test'))
    await expect.poll(() => readdir(join(root, dir))).toEqual([fresh])
    await stop()
    expect(await readdir(join(root, 'lost+found'))).toEqual([part])
    expect((await w.sql('select key from idempotency_record where user_id = $1', [user.userId]))).toEqual([{ key: 'new' }])
    await cleanRecords(w.t.db)
    // 有効なセッションは残る
    expect((await user.get('/api/v1/me')).status).toBe(200)
    expect((await user.login(PASSWORD)).status).toBe(204)
  })
})
