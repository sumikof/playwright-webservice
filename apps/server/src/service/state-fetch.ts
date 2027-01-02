import { type Binding, type CellValue, parseBusinessDate } from '@pws/shared'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { environmentStateCheck, environmentStateSource, environmentValue, stepExecution, systemEndpoint } from '../db/schema/index.js'
import { EngineError, type PlaywrightApiClient } from '../engine/client.js'
import { masker, plainText } from '../run/mask.js'
import { buildInput } from '../verify/input.js'
import { digJson, type EnvEntry, type Resolved, resolvePath } from '../verify/scope.js'
import type { Ctx, Queryable, Tx } from './context.js'
import { endpointClient, openSecret } from './environments.js'
import { AppError } from './errors.js'
import { loadTargets, type Target } from './preflight.js'

export type StateKind = 'business_date' | 'batch'
/** 観測した内容。status は対象システムが返した値そのもの */
export type Observed = { date: string; status?: string; done?: boolean }
type Source = typeof environmentStateSource.$inferSelect
type Endpoint = typeof systemEndpoint.$inferSelect
type Check = typeof environmentStateCheck.$inferSelect
type Deps = Pick<Ctx, 'db' | 'settings'>
type Got = { value: Observed } | { error: string }
export type Fetched =
  /** checkId は、この結果を得た確認。別の確認に置き換わっていれば、記録しない */
  | { state: 'got'; via: 'query' | 'screen'; got: Got; checkId?: string }
  | { state: 'pending'; drove: boolean; startedAt: Date }
  /** 呼ばれてから確かめるまでの間に、ほかの誰かが取得し終えた */
  | { state: 'known' }

const SECOND = 1000
/** 誰も確かめなくなった確認は、接続先の枠を使っているとみなさず、次に必要になったときに初めからやり直す */
export const ABANDONED = 60 * SECOND
/** 送信の応答待ち(10秒)より長くする */
const SUBMIT_DEADLINE = 30 * SECOND
const RUN_LIMIT = 10 * 60 * SECOND

/** 確かめ終えてからこの間は、待っている工程に先を譲る。工程を起こす掃引(5秒)より長くする */
const YIELD = 30 * SECOND

const t = environmentStateCheck
const active = (endpointId: string) => and(eq(t.endpointId, endpointId), gt(t.touchedAt, new Date(Date.now() - ABANDONED)))
const resting = (e: Pick<Endpoint, 'stateCheckedAt'>): boolean => !!e.stateCheckedAt && Date.now() - e.stateCheckedAt.getTime() < YIELD

/**
 * 工程から見た、確認が使っている枠の数。枠を待っている確認のためにも1つ空け、後から来た工程に先を越され続けないようにする。
 * 確認を終えた直後は空けない。確かめる状態が多いときに、確認だけが枠を使い続けるのを防ぐ。
 */
export async function activeChecks(db: Queryable, endpoint: Pick<Endpoint, 'id' | 'stateCheckedAt'>): Promise<number> {
  const rows = await db.select({ submittedAt: t.submittedAt, turn: t.turn }).from(t).where(active(endpoint.id))
  return rows.filter((r) => r.submittedAt).length + (rows.some((r) => !r.submittedAt && (r.turn || !resting(endpoint))) ? 1 : 0)
}
/** 工程を1つ送った。最も長く待っている確認1つに、次の番を渡す。まとめて渡すと、工程1つごとにすべての確認を待つことになる */
export async function passTurn(tx: Tx, endpointId: string): Promise<void> {
  const [next] = await tx.select({ id: t.id }).from(t).where(and(active(endpointId), isNull(t.submittedAt))).orderBy(desc(t.turn), asc(t.startedAt)).limit(1)
  if (next) await tx.update(t).set({ turn: true }).where(eq(t.id, next.id))
}

interface Prepared { target: Target; endpoint: Endpoint; input: Record<string, unknown>; clean: (got: Got) => Got }
/** 送る内容を組み立てる。値は実行のたびに読み直し、秘密値はここで初めて復号する */
async function prepare(ctx: Deps, source: Source, date: string | undefined): Promise<Prepared | { error: string; kind?: Target['kind'] | undefined }> {
  const { db } = ctx
  const target = (await loadTargets(db, source.projectId, source.environmentId, [source.operationId!])).get(source.operationId!)
  if (!target?.endpoint?.enabled || !target.available) return { error: '取得に使う操作が、この環境で使えません', kind: target?.kind }
  // 設定した後に、区分が直されていることがある
  if (target.kind === 'scenario' && target.sideEffect !== 'read') return { error: '取得に使う画面操作が「参照だけ」に分類されていないため、実行しません', kind: target.kind }
  const [endpoint] = await db.select().from(systemEndpoint).where(eq(systemEndpoint.id, target.endpoint.id))
  try {
    const bindings = source.inputs as Record<string, Binding>
    const values = await db.select().from(environmentValue).where(eq(environmentValue.environmentId, source.environmentId))
    const env: Record<string, EnvEntry> = Object.fromEntries(values.map((v) => [v.key, v.secretId ? { secretId: v.secretId } : { value: v.value as CellValue }]))
    const secrets = new Map<string, string>()
    for (const path of Object.values(bindings).map(pathOf)) {
      const entry = path.startsWith('env.') && Object.hasOwn(env, path.slice(4)) ? env[path.slice(4)] : undefined
      if (entry && 'secretId' in entry) secrets.set(entry.secretId, await openSecret(ctx, source.projectId, entry.secretId))
    }
    const token = endpoint!.authSecretId ? await openSecret(ctx, source.projectId, endpoint!.authSecretId) : undefined
    const built = buildInput(bindings, target.contract!.inputSchema, (b) => resolveInput(b, date, env, secrets))
    const problem = built.issues.find((i) => i.level === 'error')
    if (problem) return { error: `入力 ${problem.field}: ${problem.message}`, kind: target.kind }
    if (built.sensitive.length > 0 && !endpoint!.allowSensitive) return { error: `機密の値（${built.sensitive.join('、')}）を送る許可が、接続先にありません`, kind: target.kind }
    const mask = masker([...secrets.values(), ...(token ? [token] : [])])
    // 接続先が機密の値や認証の情報をそのまま返しても、残さない。途中で切れた秘密値は見つけられないため、伏せてから切る。
    // 日付は解析できたものなので伏せない。一部が秘密値と重なって変わると、条件を誤って判定する
    const clean = (got: Got): Got => ('error' in got ? { error: mask(got.error).slice(0, 1000) } : { value: { ...got.value, ...(got.value.status !== undefined && { status: mask(got.value.status).slice(0, 200) }) } })
    return { target, endpoint: endpoint!, input: built.input, clean }
  } catch (err) {
    if (err instanceof AppError) return { error: err.code === 'NOT_FOUND' ? '取得に使う秘密値が削除されています' : err.message, kind: target.kind }
    throw err
  }
}

const pathOf = (b: Binding): string => (b.from === 'ref' ? b.path : b.from === 'const' && b.value.k === 'ref' ? b.value.path : '')
const resolveInput = (b: Binding, date: string | undefined, env: Record<string, EnvEntry>, secrets: ReadonlyMap<string, string>): Resolved => {
  if (b.from === 'const' && b.value.k !== 'ref') return { state: 'ok', value: b.value, sensitive: false }
  const path = pathOf(b)
  if (date && path === 'target.date') return { state: 'ok', value: { k: 'date', v: date }, sensitive: false }
  if (date && path === 'target.ymd') return { state: 'ok', value: { k: 'text', v: date.replaceAll('-', '') }, sensitive: false }
  if (path.startsWith('env.')) return resolvePath(path, { columns: [], values: {}, shared: {}, env, secrets })
  return { state: 'missing', message: '使えるのは、固定の値、環境別の値、対象の業務日付だけです' }
}

/** ほかの誰かが取得し終えたかを調べる */
export type Fresh = (db: Queryable) => Promise<boolean>
/** 状態を取りに行く。照会はその場で答えが出る。画面の操作は、送信・確認を1回だけ行って返す */
export async function fetchState(ctx: Deps, source: Source, date: string | undefined, gap: number, fresh: Fresh): Promise<Fetched> {
  const p = await prepare(ctx, source, date)
  // 送れない設定になった。確認の途中であっても、そこで打ち切る
  if ('error' in p) return { state: 'got', via: p.kind === 'scenario' ? 'screen' : 'query', got: { error: p.error } }
  if (p.target.kind === 'scenario') return fetchByScreen(ctx, source, p, date, gap, fresh)
  const client = await clientOf(ctx, source, p.endpoint)
  if ('error' in client) return { state: 'got', via: 'query', got: client }
  const r = await client.runQuery(p.target.externalId, p.input)
  return { state: 'got', via: 'query', got: p.clean(r.outcome === 'ok' ? interpret(source, { rows: r.rows, rowCount: r.rowCount }, date) : { error: r.message }) }
}

async function clientOf(ctx: Deps, source: Source, to: Pick<Endpoint, 'apiBaseUrl' | 'authSecretId'>): Promise<PlaywrightApiClient | { error: string }> {
  try {
    return await endpointClient(ctx, { projectId: source.projectId, apiBaseUrl: to.apiBaseUrl, authSecretId: to.authSecretId })
  } catch (err) {
    if (err instanceof AppError) return { error: err.message }
    throw err
  }
}

/** 参照だけの操作なので、結果が分からなくなったときは、次の機会に初めからやり直してよい */
async function fetchByScreen(ctx: Deps, source: Source, p: Prepared, date: string | undefined, gap: number, fresh: Fresh): Promise<Fetched> {
  const step = await ctx.db.transaction((tx) => nextStep(tx, source, p.endpoint, date, gap, fresh))
  if (step.act === 'known') return { state: 'known' }
  if (step.act === 'wait') return { state: 'pending', drove: step.drove, startedAt: step.startedAt }
  const { check } = step
  const pending: Fetched = { state: 'pending', drove: true, startedAt: check.startedAt }
  const done = (got: Got): Fetched => ({ state: 'got', via: 'screen', got: p.clean(got), checkId: check.id })
  const client = await clientOf(ctx, source, check)
  if ('error' in client) return done(client)

  if (step.act === 'submit') {
    const r = await client.submit(p.target.externalId, p.input, check.id)
    if (r.outcome !== 'accepted') return done({ error: r.message })
    await ctx.db.update(t).set({ runId: r.runId, touchedAt: new Date() }).where(eq(t.id, check.id))
    return pending
  }
  let found
  try {
    found = await client.getRun(p.target.externalId, check.runId!)
  } catch (err) {
    if (!(err instanceof EngineError)) throw err
    return expired(check) ? done({ error: `画面の操作の結果を確認できません（${err.message}）` }) : pending
  }
  if (!found.found) return done({ error: '接続先に、画面の操作の記録がありません' })
  const { run } = found
  if (run.status === 'queued' || run.status === 'running') return expired(check) ? done({ error: `画面の操作が${RUN_LIMIT / 60 / SECOND}分を過ぎても終わりません` }) : pending
  if (run.status === 'interrupted') return done({ error: '接続先が再起動し、画面の操作が中断しました' })
  if (run.status === 'passed') return done(interpret(source, run.data ?? {}, date))
  const at = run.steps.find((s) => s.status === 'failed')?.name
  return done({ error: `画面の操作が失敗しました${at ? `（${at}）` : ''}: ${plainText(run.error?.message ?? '理由は分かりません')}` })
}
const expired = (c: Check): boolean => Date.now() - c.submittedAt!.getTime() > RUN_LIMIT

type Step = { act: 'known' } | { act: 'wait'; drove: boolean; startedAt: Date } | { act: 'submit' | 'poll'; check: Check }
/** 次にすることを決める。同じ状態の確認は、Workerがいくつあっても1つだけにする */
async function nextStep(tx: Tx, source: Source, seen: Endpoint, date: string | undefined, gap: number, fresh: Fresh): Promise<Step> {
  const now = new Date()
  const wait: Step = { act: 'wait', drove: true, startedAt: now }
  // 接続先 → 取得の方法 → 確認 の順にロックする。確認の行を先に作ると、同時に始めた別の確認と互いに待ち合う
  const [endpoint] = await tx.select().from(systemEndpoint).where(eq(systemEndpoint.id, seen.id)).for('update')
  const s = environmentStateSource
  const [config] = await tx.select({ configuredAt: s.configuredAt }).from(s).where(eq(s.id, source.id)).for('share')
  const moved = (at: Pick<Endpoint, 'apiBaseUrl' | 'authSecretId'>): boolean => at.apiBaseUrl !== endpoint!.apiBaseUrl || at.authSecretId !== endpoint!.authSecretId
  // 送る内容を組み立てている間に、設定か接続先が変わった。次に初めから組み立てる
  if (!config || config.configuredAt?.getTime() !== source.configuredAt?.getTime() || !endpoint || moved(seen)) return wait
  const since = (d: Date): number => now.getTime() - d.getTime()
  const start = async (): Promise<Check | undefined> => (await tx.insert(t).values({ sourceId: source.id, date: date ?? '', endpointId: endpoint.id, apiBaseUrl: endpoint.apiBaseUrl, authSecretId: endpoint.authSecretId, startedAt: now, touchedAt: now }).onConflictDoNothing().returning())[0]
  let check = await start()
  if (check) {
    // 結果の記録と確認の削除は同時なので、作れたときに新しい観測があれば、いま終わったところ
    if (await fresh(tx)) {
      await tx.delete(t).where(eq(t.id, check.id))
      return { act: 'known' }
    }
  } else {
    ;[check] = await tx.select().from(t).where(and(eq(t.sourceId, source.id), eq(t.date, date ?? ''))).for('update')
    // ちょうど終わったところ。次に読めば分かる
    if (!check) return wait
    const lost = !check.runId && check.submittedAt && since(check.submittedAt) > SUBMIT_DEADLINE
    if (lost || check.endpointId !== endpoint.id || moved(check) || since(check.touchedAt) > ABANDONED) {
      // 前の確認の結果は古いため、使わない
      await tx.delete(t).where(eq(t.id, check.id))
      check = (await start())!
    } else if (since(check.touchedAt) < gap) return { act: 'wait', drove: false, startedAt: check.startedAt }
  }
  await tx.update(t).set({ touchedAt: now }).where(eq(t.id, check.id))
  if (check.runId) return { act: 'poll', check }
  if (check.submittedAt) return { act: 'wait', drove: true, startedAt: check.startedAt }
  const steps = await tx.$count(stepExecution, and(eq(stepExecution.endpointId, endpoint.id), inArray(stepExecution.status, ['SUBMITTING', 'RUNNING'])))
  const others = await tx.$count(t, and(active(endpoint.id), ne(t.id, check.id), isNotNull(t.submittedAt)))
  if (steps + others >= endpoint.maxConcurrency || (!check.turn && resting(endpoint) && (await hasReady(tx, endpoint.id)))) return { act: 'wait', drove: true, startedAt: check.startedAt }
  await tx.update(t).set({ submittedAt: now }).where(eq(t.id, check.id))
  return { act: 'submit', check }
}

/** 枠が空けばすぐに送れる工程があるか。条件は attempt.ts の wake に合わせる */
async function hasReady(tx: Tx, endpointId: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`
    select 1 from step_execution s join execution_attempt a on a.id = s.attempt_id
    where s.endpoint_id = ${endpointId} and s.status = 'READY' and a.intent = 'RUN' and s.next_check_at is null and s.observed_business_date is not distinct from s.expected_business_date limit 1`)
  return rows.length > 0
}

/** 対象システムの値を読む。読めないものを、成立とも不成立ともみなさない */
export function interpret(source: Pick<Source, 'kind' | 'valuePath' | 'successValue'>, output: unknown, date: string | undefined): Got {
  const found = digJson(output, source.valuePath.split('.'))
  if (source.kind === 'business_date') {
    const day = found.found ? parseBusinessDate(found.value) : undefined
    return day ? { value: { date: day } } : { error: found.found ? '結果を日付として読めません' : `結果に ${source.valuePath} がありません` }
  }
  // まだ記録のないバッチは、行が返らない。取得の失敗とは区別する
  if (!found.found && (output as { rowCount?: unknown }).rowCount === 0) return { value: { date: date!, status: '記録なし', done: false } }
  if (!found.found) return { error: `結果に ${source.valuePath} がありません` }
  const status = String(found.value ?? 'NULL').trim()
  return { value: { date: date!, status, done: status === source.successValue.trim() } }
}
