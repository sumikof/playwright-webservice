import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Logger } from '../logger.js'
import { TooLargeError } from '../artifact-store.js'
import { artifact, stepExecution, stepSubmission } from '../db/schema/index.js'
import type { EngineRun } from '../engine/client.js'
import type { Tx } from '../service/context.js'
import { endpointClient } from '../service/environments.js'
import { type Attempt, notify } from './attempt.js'
import type { EngineDeps } from './engine.js'
import { MASK } from '../verify/evaluate.js'

const MAX_BYTES = 200 * 1024 * 1024
const ATTEMPTS = 3
/** 保存先の満杯・容量の上限・故障・書き込みの禁止 */
const STORAGE = new Set(['ENOSPC', 'EDQUOT', 'EIO', 'EROFS', 'EACCES', 'ESTALE'])
const STORAGE_WAIT = 24 * 60 * 60 * 1000
/** 取り込み中に止まったとき、別のWorkerが引き継ぐまでの時間(秒)。取得の制限時間より長くする */
const LEASE = 180

/** 実行の結果と同じトランザクションで、取り込む証跡を記録する。取り込まないものも理由を残す */
export async function recordArtifacts(tx: Tx, a: Attempt, step: Attempt['steps'][number], found: EngineRun['artifacts']): Promise<void> {
  if (found.length === 0) return
  // 送った値に機密があれば、入力値をそのまま含む Trace は取り込まない(連携設計 3章)
  const sensitive = JSON.stringify(step.input).includes(MASK)
  const names = await a.mask(found.map((f) => f.name))
  await tx.insert(artifact).values(found.map((f, i) => {
    const base = { projectId: a.row.projectId, stepExecutionId: step.id, kind: f.kind, name: names[i]!, restricted: f.kind === 'trace' }
    const withheld = f.kind === 'trace' && sensitive ? '機密の値を入力した操作のため、保存していません' : names[i] !== f.name ? '名前に機密の値を含むため、保存していません' : undefined
    if (withheld) return { ...base, status: 'withheld' as const, statusReason: withheld }
    if (!a.settings.artifacts) return { ...base, status: 'unavailable' as const, statusReason: '証跡の保存先が設定されていません' }
    return { ...base, status: 'pending' as const, statusReason: '取り込んでいます', fetchAfter: new Date() }
  }))
}

/** 取り込み待ちの証跡がなくなるまで、1つずつ取り込む */
export async function fetchArtifacts(deps: EngineDeps, logger: Logger, stopped: () => boolean = () => false): Promise<void> {
  while (!stopped() && (await fetchNext(deps, logger)));
}

async function fetchNext({ db, settings }: EngineDeps, logger: Logger): Promise<boolean> {
  const store = settings.artifacts
  if (!store) return false
  const [row] = await db.update(artifact)
    .set({ fetchAttempts: sql`${artifact.fetchAttempts} + 1`, fetchAfter: sql`now() + make_interval(secs => ${LEASE})` })
    .where(inArray(artifact.id, db.select({ id: artifact.id }).from(artifact).where(and(isNotNull(artifact.fetchAfter), sql`${artifact.fetchAfter} <= now()`)).orderBy(artifact.fetchAfter).limit(1).for('update', { skipLocked: true })))
    .returning()
  if (!row) return false
  let patch: Partial<typeof artifact.$inferInsert>
  try {
    const [source] = await db
      .select({ projectId: stepExecution.projectId, apiBaseUrl: stepSubmission.apiBaseUrl, authSecretId: stepSubmission.authSecretId, runId: stepSubmission.externalRunId })
      .from(stepExecution)
      .innerJoin(stepSubmission, eq(stepSubmission.stepExecutionId, stepExecution.id))
      .where(and(eq(stepExecution.id, row.stepExecutionId), isNotNull(stepSubmission.externalRunId), sql`${stepSubmission.submittedAt} <= ${row.createdAt.toISOString()}::timestamptz`))
      .orderBy(desc(stepSubmission.submissionNo)).limit(1)
    const client = await endpointClient({ db, settings }, source!)
    const { body } = await client.openArtifact(source!.runId!, row.name)
    const key = `${row.projectId}/${row.id}`
    const saved = await store.put(key, body, MAX_BYTES)
    const contentType = detect(saved.head)
    // 画像と名乗っていても、中身が違えば Trace と同じ扱いにする
    patch = { status: 'available', statusReason: null, storageKey: key, sizeBytes: saved.sizeBytes, sha256: saved.sha256, contentType, restricted: row.restricted || !contentType.startsWith('image/'), fetchAfter: null }
  } catch (err) {
    logger.warn({ err, artifactId: row.id, attempt: row.fetchAttempts }, 'artifact was not saved')
    // 保存先の満杯などは、証跡の側の失敗として数えない。空きができたら取り込む
    const store = (err as NodeJS.ErrnoException).syscall !== undefined && STORAGE.has((err as NodeJS.ErrnoException).code ?? '') && Date.now() - row.createdAt.getTime() < STORAGE_WAIT
    const final = !store && (err instanceof TooLargeError || row.fetchAttempts >= ATTEMPTS)
    patch = store ? { statusReason: '証跡の保存先に書き込めないため、待っています。管理者に連絡してください', fetchAttempts: row.fetchAttempts - 1, fetchAfter: new Date(Date.now() + 60_000) } : final
      ? { status: 'unavailable', statusReason: err instanceof TooLargeError ? `大きすぎるため保存していません（上限 ${MAX_BYTES / 1024 / 1024} MB）` : '接続先から取り込めませんでした', fetchAfter: null }
      : { fetchAfter: new Date(Date.now() + 5000 * row.fetchAttempts) }
  }
  await db.transaction(async (tx) => {
    await tx.update(artifact).set(patch).where(and(eq(artifact.id, row.id), eq(artifact.status, 'pending')))
    if (patch.status || patch.statusReason) await notify(tx, row.projectId)
  })
  return true
}

/** 接続先が名乗る種類は信じず、中身で決める。画像と分かるものだけを画面に表示する */
function detect(head: Buffer): string {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (head.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004') return 'application/zip'
  return 'application/octet-stream'
}
