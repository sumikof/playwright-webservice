import { z } from 'zod'
import type { Issue } from '../service/errors.js'
import { type CatalogEntry, readCatalog } from './contract.js'

export interface EngineTarget {
  baseUrl: string
  token?: string | undefined
}

const summaries = z.array(z.object({ id: z.string().regex(/^[\w.-]+$/), summary: z.string(), tags: z.array(z.string()) }))

/** params は受け取っても捨てる。機密が含まれることがあり、保存もログ出力もしない */
const runSchema = z.object({
  runId: z.string(),
  status: z.enum(['queued', 'running', 'passed', 'failed', 'interrupted']),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  steps: z.array(z.object({ name: z.string(), status: z.enum(['passed', 'failed']), durationMs: z.number(), error: z.object({ message: z.string() }).optional() })),
  data: z.unknown(),
  error: z.object({ message: z.string(), stack: z.string().optional() }).nullable(),
  artifacts: z.array(z.object({ kind: z.enum(['screenshot', 'trace']), name: z.string() })),
})
export type EngineRun = z.infer<typeof runSchema>

/** notAccepted = 実行されていないことが確実 / unknown = 実行されたかもしれない */
export type SubmitResult = { outcome: 'accepted'; runId: string } | { outcome: 'notAccepted' | 'rejected' | 'unknown'; message: string }
export type RunLookup = { found: true; run: EngineRun } | { found: false }
export type QueryResult =
  | { outcome: 'ok'; rows: Record<string, unknown>[]; rowCount: number }
  | { outcome: 'rejected' | 'failed' | 'unavailable'; message: string }

/** 通信できなかった、または応答を読み取れなかった */
export class EngineError extends Error {}

const MB = 1024 * 1024
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])
const codesOf = (err: unknown): string[] => {
  const cause = (err as { cause?: { code?: string; errors?: { code?: string }[] } }).cause
  return [cause?.code, ...(cause?.errors ?? []).map((e) => e.code)].filter((c) => c !== undefined)
}

async function readText(res: Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength
    if (size > limit) throw new EngineError(`応答が大きすぎます(上限 ${limit / MB} MB)`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 既存APIは400の理由を返さない。項目ごとの理由は、送信前の検査で示す */
const REJECTED = '入力が操作の契約に合いません'

/** 既存 playwright-api との通信。接続先は管理者が登録したものだけを渡す */
export class PlaywrightApiClient {
  private readonly base: string
  constructor(private readonly target: EngineTarget) {
    this.base = target.baseUrl.replace(/\/+$/, '')
  }

  private async send(method: 'GET' | 'POST', path: string, timeoutMs: number, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${this.base}${path}`, {
      method,
      // 登録した接続先以外へ誘導されないようにする
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        ...(this.target.token && { authorization: `Bearer ${this.target.token}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
  }

  private async getJson(path: string, timeoutMs = 10_000): Promise<{ status: number; body: unknown }> {
    try {
      const res = await this.send('GET', path, timeoutMs)
      const text = await readText(res, 10 * MB)
      return { status: res.status, body: res.ok ? (JSON.parse(text) as unknown) : undefined }
    } catch (err) {
      if (err instanceof EngineError) throw err
      if (err instanceof SyntaxError) throw new EngineError('応答がJSONではありません。URLが playwright-api を指しているか確認してください')
      if ((err as Error).name === 'TimeoutError') throw new EngineError('時間内に応答がありません')
      throw new EngineError(`接続できません(${codesOf(err)[0] ?? '通信エラー'})`)
    }
  }

  /** 稼働していれば、版を返す(返さない playwright-api もある) */
  async health(): Promise<string | undefined> {
    const { status, body } = await this.getJson('/health', 5000)
    if (status !== 200 || (body as { status?: unknown }).status !== 'ok') throw new EngineError(`稼働を確認できません(HTTP ${status})`)
    const { build, version } = body as { build?: unknown; version?: unknown }
    return [build, version].find((v) => typeof v === 'string' && v !== '' && v.length <= 200) as string | undefined
  }

  async fetchCatalog(): Promise<{ entries: CatalogEntry[]; issues: Issue[] }> {
    const [scenarios, queries, doc] = await Promise.all(['/scenarios', '/queries', '/doc'].map((p) => this.getJson(p)))
    for (const [name, r] of [['/scenarios', scenarios!], ['/doc', doc!]] as const) {
      if (r.status !== 200) throw new EngineError(`${name} を取得できません(HTTP ${r.status})`)
    }
    // 名前付きクエリのない版もある
    const parsed = z.object({ scenario: summaries, query: summaries }).safeParse({ scenario: scenarios!.body, query: queries!.status === 404 ? [] : queries!.body })
    if (!parsed.success) throw new EngineError('一覧の形式が想定と違います')
    return readCatalog(parsed.data, doc!.body)
  }

  async submit(scenarioId: string, params: unknown, requestId: string): Promise<SubmitResult> {
    let res: Response
    let text: string
    try {
      res = await this.send('POST', `/scenarios/${encodeURIComponent(scenarioId)}/runs`, 10_000, params, { 'x-client-request-id': requestId })
      text = await readText(res, MB)
    } catch (err) {
      const codes = codesOf(err)
      // 接続の確立に失敗したときだけ、届いていないと言い切れる
      if (codes.length > 0 && codes.every((c) => NOT_CONNECTED.has(c))) return { outcome: 'notAccepted', message: `接続できません(${codes[0]})` }
      return { outcome: 'unknown', message: '送信後に応答を受け取れませんでした' }
    }
    if (res.status === 202) {
      try {
        return { outcome: 'accepted', runId: z.object({ runId: z.string().regex(/^[\w-]+$/) }).parse(JSON.parse(text)).runId }
      } catch {
        return { outcome: 'unknown', message: '受け付けられましたが、実行IDを読み取れませんでした' }
      }
    }
    // 途中の中継装置も503を返す。送信後に切れた場合があるため、playwright-api 自身の応答だけを未実行とみなす
    if (res.status === 503 && text.includes('Queue is full')) return { outcome: 'notAccepted', message: '接続先の実行待ちが満杯です' }
    if (res.status === 400) return { outcome: 'rejected', message: REJECTED }
    if (res.status === 404) return { outcome: 'rejected', message: 'この操作は接続先に存在しません。操作の同期を行ってください' }
    if (res.status === 401 || res.status === 403) return { outcome: 'rejected', message: `接続先の認証に失敗しました(HTTP ${res.status})` }
    return { outcome: 'unknown', message: `想定しない応答です(HTTP ${res.status})` }
  }

  async getRun(scenarioId: string, runId: string): Promise<RunLookup> {
    const { status, body } = await this.getJson(`/scenarios/${encodeURIComponent(scenarioId)}/runs/${encodeURIComponent(runId)}`)
    if (status === 404) return { found: false }
    if (status !== 200) throw new EngineError(`実行の状態を取得できません(HTTP ${status})`)
    const parsed = runSchema.safeParse(body)
    if (!parsed.success) throw new EngineError('実行結果の形式が想定と違います')
    return { found: true, run: parsed.data }
  }

  async runQuery(queryId: string, params: unknown): Promise<QueryResult> {
    let res: Response
    let text: string
    try {
      res = await this.send('POST', `/queries/${encodeURIComponent(queryId)}`, 60_000, params)
      text = await readText(res, 20 * MB)
    } catch (err) {
      return err instanceof EngineError ? { outcome: 'failed', message: err.message } : { outcome: 'unavailable', message: '接続できないか、時間内に応答がありません' }
    }
    if (res.status === 400) return { outcome: 'rejected', message: REJECTED }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return { outcome: 'failed', message: `応答がJSONではありません(HTTP ${res.status})` }
    }
    if (res.status === 200) {
      const parsed = z.object({ rows: z.array(z.record(z.string(), z.unknown())), rowCount: z.number() }).safeParse(body)
      return parsed.success ? { outcome: 'ok', ...parsed.data } : { outcome: 'failed', message: '応答の形式が想定と違います' }
    }
    const message = (body as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`
    return { outcome: res.status === 503 || res.status === 504 ? 'unavailable' : 'failed', message }
  }

  /** 証跡の本文。呼び出し側で大きさを制限しながら読む */
  async openArtifact(runId: string, name: string): Promise<{ body: ReadableStream<Uint8Array>; contentType: string }> {
    const res = await this.send('GET', `/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(name)}`, 120_000)
    if (!res.ok || !res.body) throw new EngineError(`証跡を取得できません(HTTP ${res.status})`)
    return { body: res.body, contentType: res.headers.get('content-type') ?? '' }
  }
}

/** 許可一覧の書式: host / host:port / *.example.internal */
export function isAllowedUrl(url: string, allowed: readonly string[]): boolean {
  if (/[?#\\]/.test(url)) return false
  const u = URL.parse(url)
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) return false
  return allowed.some((p) => {
    if (p.startsWith('*.')) return u.hostname.endsWith(p.slice(1)) && u.hostname.length > p.length - 1
    return p.includes(':') ? u.host === p || `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}` === p : u.hostname === p
  })
}
