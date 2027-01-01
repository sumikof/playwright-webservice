import { createHash } from 'node:crypto'
import { VERDICT_TEXT, type Verdict } from '@pws/shared'
import { type SQL, sql } from 'drizzle-orm'
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import type { ArtifactStore } from '../../artifact-store.js'
import { type Cell, type Sheet, writeWorkbook } from '../../xlsx/write.js'
import { audit, type Ctx, requireRole } from '../context.js'
import { AppError } from '../errors.js'
import { getPlan } from '../plans.js'

export interface EvidenceRow {
  id: string; specId: string; spec: string; caseCode: string; caseName: string; attemptNo: number; latest: boolean; verdict: Verdict; step: string; kind: string; name: string; status: string; reason: string | null
  sizeBytes: number | null; sha256: string | null; restricted: boolean; storageKey: string | null; createdAt: Date
  /** ZIP の中の場所 */ path: string
}
const KIND: Record<string, string> = { screenshot: '画像', trace: 'Trace', log: 'ログ', query_result: '照会の結果', attachment: '添付' }
const STATUS: Record<string, string> = { pending: '取得中', available: '保存済み', unavailable: '取得できず', withheld: '機密のため取得しない', expired: '保管期限切れ' }

/** Windows でも開ける名前にする。経路の区切りと、制御文字、予約された名前を残さない */
export function safeName(name: string, max = 40): string {
  const s = name.normalize('NFC').replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, '_').trim()
  const dot = s.lastIndexOf('.')
  const ext = dot > 0 && s.length - dot <= 10 ? s.slice(dot) : ''
  const body = [...(ext ? s.slice(0, dot) : s)].slice(0, max).join('').replace(/[. ]+$/, '')
  return `${body === '' || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(body) ? `_${body}` : body}${ext.replace(/[. ]+$/, '')}`
}

/** 計画の中で通した試行の番号。数え直した実行も、別の番号にする */
export const ATTEMPT_NO = (planId: string): SQL => sql`(select a.id, (row_number() over w)::int as no, row_number() over w = count(*) over (partition by i.id) as newest from plan_item i join execution e on e.plan_item_id = i.id join execution_attempt a on a.execution_id = e.id where i.plan_id = ${planId} window w as (partition by i.id order by e.created_at, e.id, a.attempt_no))`

export async function listEvidence(ctx: Ctx, projectId: string, planId: string): Promise<EvidenceRow[]> {
  await getPlan(ctx, projectId, planId)
  const { rows } = await ctx.db.execute<Omit<EvidenceRow, 'path' | 'sizeBytes' | 'createdAt'> & { sizeBytes: string | null; createdAt: string }>(sql`
    select f.id, s.id as "specId", s.code as spec, c.code as "caseCode", c.name as "caseName", n.no as "attemptNo", n.newest as latest, coalesce(a.manual_verdict, a.verdict) as verdict, x.step_path as step,
      f.kind, f.name, f.status, f.status_reason as reason, f.size_bytes as "sizeBytes", f.sha256, f.restricted, f.storage_key as "storageKey", f.created_at as "createdAt"
    from plan_item i join execution e on e.plan_item_id = i.id join execution_attempt a on a.execution_id = e.id join ${ATTEMPT_NO(planId)} n on n.id = a.id join step_execution x on x.attempt_id = a.id join artifact f on f.step_execution_id = x.id
      join test_case c on c.id = i.case_id join test_spec s on s.id = c.spec_id
    where i.plan_id = ${planId} and i.removed_at is null order by s.code, c.position, c.id, n.no, x.started_at, x.step_path, f.kind, f.name, f.id`)
  const used = new Map<string, number>()
  // 大文字と小文字だけが違う名前も、展開すると重なる
  const unique = (path: string, key = path.toLowerCase()): string => {
    const n = (used.get(key) ?? 0) + 1
    used.set(key, n)
    return n === 1 ? path : unique(path.replace(/(\.[^./]*)?$/, `_${n}$1`))
  }
  return rows.map((r) => ({ ...r, sizeBytes: r.sizeBytes === null ? null : Number(r.sizeBytes), createdAt: new Date(r.createdAt), path: unique([safeName(r.spec), safeName(r.caseCode || r.caseName || 'IDなし'), `試行${r.attemptNo}`, `${safeName(r.step)}_${safeName(r.name)}`].join('/')) }))
}

export const evidenceSheet = (rows: readonly EvidenceRow[], result?: ReadonlyMap<string, string>): Sheet => ({
  name: '証跡一覧', head: ['仕様ID', 'ケースID', 'ケース', '試行', '結果', '工程', '種類', '名前', '状態', '理由', 'サイズ（バイト）', 'SHA-256', '閲覧', 'ZIPの中の場所', ...(result ? ['ZIPへの収録'] : [])],
  rows: rows.map((r): Cell[] => [r.spec, r.caseCode, r.caseName, r.attemptNo, VERDICT_TEXT(r.verdict), r.step, KIND[r.kind] ?? r.kind, r.name, STATUS[r.status] ?? r.status, r.reason, r.sizeBytes, r.sha256, r.restricted ? '設計者以上' : '全員', r.status === 'available' ? r.path : null, ...(result ? [result.get(r.id) ?? ''] : [])]),
})

/** ZIP64 を使わない形式で扱える範囲に、余裕を持たせる */
const MAX_BYTES = 3_000_000_000
const MAX_FILES = 60_000
export interface EvidenceRequest { /** 途中の試行も含める */ all: boolean; /** Trace など、設計者以上に限るもの */ restricted: boolean; specId?: string | undefined; /** 不合格・エラーのケースだけ */ failed: boolean }

interface Picked { planCode: string; rows: EvidenceRow[]; files: EvidenceRow[]; bytes: number; /** 出力できない理由 */ problem: string | null }
async function pick(ctx: Ctx, projectId: string, planId: string, q: EvidenceRequest): Promise<Picked> {
  await requireRole(ctx.db, ctx.actor, projectId, q.restricted ? 'designer' : 'viewer')
  const plan = await getPlan(ctx, projectId, planId)
  const rows = (await listEvidence(ctx, projectId, planId)).filter((r) => (q.all || r.latest) && (!q.specId || r.specId === q.specId) && (!q.failed || r.verdict === 'FAIL' || r.verdict === 'ERROR'))
  const files = rows.filter((r) => r.status === 'available' && (q.restricted || !r.restricted))
  const bytes = files.reduce((n, f) => n + f.sizeBytes!, 0)
  const problem = files.length === 0 ? '条件に合う、保存済みの証跡がありません'
    : bytes > MAX_BYTES || files.length > MAX_FILES ? `証跡が大きすぎます（${files.length.toLocaleString()}件、${Math.ceil(bytes / 1_000_000).toLocaleString()} MB）。仕様を選ぶか、不合格だけにして、分けて出力してください` : null
  return { planCode: plan.code, rows, files, bytes, problem }
}
export async function summarizeEvidence(ctx: Ctx, projectId: string, planId: string, q: EvidenceRequest): Promise<{ files: number; bytes: number; problem: string | null }> {
  const { files, bytes, problem } = await pick(ctx, projectId, planId, q)
  return { files: files.length, bytes, problem }
}

/** ファイルを1つずつ読みながら書き出す。全体をメモリーに載せない */
export async function openEvidenceZip(ctx: Ctx, projectId: string, planId: string, q: EvidenceRequest): Promise<{ name: string; body: ReadableStream<Uint8Array> }> {
  const { planCode, rows, files, bytes, problem } = await pick(ctx, projectId, planId, q)
  if (problem !== null) throw new AppError('INVALID_STATE', problem)
  const store = ctx.settings.artifacts
  if (!store) throw new AppError('INVALID_STATE', '証跡の保存先が設定されていません。管理者に連絡してください')
  await audit(ctx.db, ctx.actor, { action: 'plan.export_evidence', projectId, targetType: 'plan', targetId: planId, detail: { files: files.length, bytes, restricted: files.filter((f) => f.restricted).length } })
  return { name: `${safeName(planCode)}_証跡_${new Date().toISOString().slice(0, 10)}.zip`, body: ReadableStream.from(zipOf(store, rows, files)) as ReadableStream<Uint8Array> }
}

async function* zipOf(store: ArtifactStore, rows: readonly EvidenceRow[], files: readonly EvidenceRow[]): AsyncGenerator<Uint8Array> {
  const ready: Uint8Array[] = []
  const zip = new Zip((err, chunk) => { if (err) throw err; ready.push(chunk) })
  const result = new Map(rows.map((r) => [r.id, r.status !== 'available' ? '' : files.includes(r) ? '' : '含めていない（設計者以上だけが見られる）']))
  for (const f of files) {
    const body = await store.open(f.storageKey!)
    if (!body) { result.set(f.id, '保存先にファイルがない'); continue }
    // 画像と Trace は圧縮済み
    const entry = f.kind === 'log' || f.kind === 'query_result' ? new ZipDeflate(f.path, { level: 6 }) : new ZipPassThrough(f.path)
    entry.mtime = f.createdAt
    zip.add(entry)
    const hash = createHash('sha256')
    for await (const chunk of body) {
      hash.update(chunk)
      entry.push(chunk)
      yield* ready.splice(0)
    }
    entry.push(new Uint8Array(), true)
    yield* ready.splice(0)
    result.set(f.id, hash.digest('hex') === f.sha256 ? '収録' : '収録（保存したときの内容と一致しない）')
  }
  const list = new ZipPassThrough('証跡一覧.xlsx')
  zip.add(list)
  list.push(writeWorkbook([evidenceSheet(rows, result)]), true)
  zip.end()
  yield* ready
}
