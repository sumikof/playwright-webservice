import { recordArtifacts } from './artifacts.js'
import { and, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { appUser, stepExecution, stepSubmission, systemEndpoint } from '../db/schema/index.js'
import { EngineError, type EngineRun, type PlaywrightApiClient, type QueryResult, type RunLookup, type SubmitResult } from '../engine/client.js'
import type { Settings, Tx } from '../service/context.js'
import { AppError } from '../service/errors.js'
import { endpointClient } from '../service/environments.js'
import { checkSetup, loadTargets } from '../service/preflight.js'
import { ANY_AGE, followChecks, type Look, observe, readState } from '../service/state.js'
import { activeChecks, passTurn } from '../service/state-fetch.js'
import { buildsAt } from '../service/target-health.js'
import { MASK } from '../verify/evaluate.js'
import { plainText } from './mask.js'
import { buildInput } from '../verify/input.js'
import { Attempt, seconds, type StepRow, wake, gated, planSlots } from './attempt.js'
import { stateDelay, evaluateWait, type Need, type Seen } from './wait.js'

/** 単位は秒。根拠は docs/design/execution.md 5章 */
export const TIMING = {
  /** 待っている工程の確認が、これだけ遅れたらジョブが失われたとみなす。混み合ったときに、ジョブを増やし続けない長さにする */
  waitGrace: 60,
  /** 送信の応答待ち(10秒)より長くする */
  submitDeadline: 30,
  /** 照会の応答待ち(60秒)より長くする */
  queryDeadline: 90,
  pollMin: 1, pollMax: 10,
  externalLimit: 1800,
  readRetries: 2, readRetryDelay: 5,
  backoffMin: 10, backoffMax: 300,
  /** 予定時刻をこれだけ過ぎた工程は、ジョブが失われたとみなす */
  sweepGrace: 3,
  /** 内部エラーの後、やり直すまで */
  postponeDelay: 30,
  /** 業務日付・バッチの観測を使い回す時間。多数のケースが待っていても、照会はこの間隔に1回程度で済む */
  stateTtl: 30,
  statePoll: 60,
  /** 画面の操作で知る状態。1回が重いため、使い回す時間も調べ直す間隔も長くする */
  screenTtl: 120, screenPoll: 180,
  /** 進行中の画面の操作を確かめる間隔。ほかの工程が確かめている間は、終わったときに起こされるのを待つ */
  checkPoll: 5, checkWait: 30,
  /** これだけ誰も確かめていない画面の操作は、掃引が続きを確かめる */
  checkFollow: 10,
  /** 通知を受けたときに起こす。起こせなかった場合に備えた確認の間隔 */
  signalPoll: 60,
}
/** 接続先の空きとは関係なく、時刻か出来事で進む工程。中断から再開した試行を進め直す印も含む */
const HELD = sql`(${stepExecution.status} in ('WAITING', 'BLOCKED') or (${stepExecution.status} = 'READY' and (${stepExecution.endpointId} is null or ${stepExecution.observedBusinessDate} is distinct from ${stepExecution.expectedBusinessDate})))`
const INTERNAL = '処理中に内部エラーが起きました。自動でやり直します'
export interface EngineDeps { db: Db; settings: Settings; timing?: Partial<typeof TIMING> }

type Submission = typeof stepSubmission.$inferSelect
interface Send { kind: 'submit' | 'query'; runId?: never; client: PlaywrightApiClient; externalId: string; requestId: string; input: unknown }
interface Ask { kind: 'ask'; needs: Need[] }
interface Poll { kind: 'poll'; client: PlaywrightApiClient | EngineError; externalId: string; requestId: string; runId: string }

export class Engine {
  private readonly timing: typeof TIMING
  constructor(readonly deps: EngineDeps) {
    this.timing = { ...TIMING, ...deps.timing }
  }

  /** 工程を1歩進める。重複して呼ばれても、状態を確かめてから動くため二度目は何もしない */
  async handle(stepId: string, force = false): Promise<void> {
    const seen: Seen = new Map()
    let work = await this.locked(stepId, (tx, a, step) => this.next(tx, a, step, seen, force))
    if (work?.kind === 'ask') {
      // 調べた結果を持って、もう一度だけ判断する
      await Promise.all(work.needs.map(async (n) => seen.set(n.key, await n.run())))
      work = await this.locked(stepId, (tx, a, step) => this.next(tx, a, step, seen, force))
    }
    if (!work || work.kind === 'ask') return
    // 通信の間は、DBの接続もロックも持たない
    if (work.kind === 'poll') {
      const found = work.client instanceof EngineError ? work.client : await work.client.getRun(work.externalId, work.runId).catch((err: unknown) => {
        if (err instanceof EngineError) return err
        throw err
      })
      await this.locked(stepId, (tx, a, step) => this.settlePoll(tx, a, step, work, found))
    } else if (work.kind === 'submit') {
      const result = await work.client.submit(work.externalId, work.input, work.requestId)
      await this.locked(stepId, (tx, a, step) => this.settleSubmit(tx, a, step, work.requestId, result))
    } else {
      const result = await work.client.runQuery(work.externalId, work.input)
      await this.locked(stepId, (tx, a, step) => this.settleQuery(tx, a, step, work.requestId, result))
    }
  }

  private locked<T>(stepId: string, work: (tx: Tx, a: Attempt, step: StepRow) => Promise<T>): Promise<T | undefined> {
    return this.deps.db.transaction(async (tx) => {
      const [found] = await tx.select({ attemptId: stepExecution.attemptId }).from(stepExecution).where(eq(stepExecution.id, stepId))
      const a = found && (await Attempt.lock(tx, this.deps.settings, found.attemptId))
      return a && work(tx, a, a.steps.find((s) => s.id === stepId)!)
    })
  }

  private async next(tx: Tx, a: Attempt, step: StepRow, seen: Seen, force: boolean): Promise<Send | Poll | Ask | undefined> {
    if (a.isBehind()) {
      await a.commit()
      if (step.status === 'BLOCKED') await tx.update(stepExecution).set({ nextCheckAt: null }).where(eq(stepExecution.id, step.id))
    }
    // 別の知らせで、すでに調べ終えた。次のジョブは登録済みなので、ここで登録し直すとジョブが増え続ける
    if (!force && seen.size === 0 && (step.status === 'WAITING' || gated(step)) && step.nextCheckAt && step.nextCheckAt > seconds(2)) return undefined
    if (step.kind !== 'operation') {
      if (step.status === 'WAITING') {
        const needs = await evaluateWait(tx, this.deps, a, step, seen, this.timing)
        return needs.length > 0 ? { kind: 'ask', needs } : undefined
      }
      if (step.status === 'READY') await a.commit()
      return undefined
    }
    if (!step.endpointId) return undefined
    if (step.status === 'READY') {
      const gate = await this.gate(tx, a, step, seen)
      return gate === 'closed' ? undefined : (gate ?? this.claim(tx, a, step, step.endpointId))
    }
    const sub = await lastSubmission(tx, step.id)
    if (step.status === 'SUBMITTING' && sub && sub.deadlineAt < new Date()) {
      // 送信したWorkerが、応答を記録する前に止まった
      await settle(tx, sub.requestId, { outcome: 'unknown' })
      await this.lost(tx, a, step, { type: 'responseLost' }, '送信中に処理が中断し、実行されたか分かりません')
    }
    if (step.status === 'RUNNING' && sub?.externalRunId) {
      const target = await this.target(tx, a, step)
      if (!target) return undefined
      // 送った先と同じ接続先へ照会する。途中で接続先の設定が変わっても、別の環境の結果と取り違えない
      return { kind: 'poll', client: await this.openSent(tx, a, sub), externalId: target.externalId, requestId: sub.requestId, runId: sub.externalRunId }
    }
    return undefined
  }

  /** 環境の業務日付が予定の日でなければ、送らずに待つ。環境の日付は変えない */
  private async gate(tx: Tx, a: Attempt, step: StepRow, seen: Seen): Promise<Ask | 'closed' | undefined> {
    const expected = step.expectedBusinessDate
    if (!expected) return undefined
    if (a.row.intent !== 'RUN') {
      // 再開したときに起こす
      await tx.update(stepExecution).set({ nextCheckAt: null }).where(eq(stepExecution.id, step.id))
      return 'closed'
    }
    const r = await readState(tx, a.environmentId, { kind: 'business_date', key: '' }, seen.has(step.id) ? ANY_AGE : { query: this.timing.stateTtl, screen: this.timing.screenTtl })
    if (r.state === 'stale' || (r.state === 'pending' && !seen.has(step.id))) return { kind: 'ask', needs: [{ key: step.id, run: () => observe(this.deps, r.sourceId, undefined, { maxAge: this.timing.screenTtl }) }] }
    const observed = r.state === 'known' ? r.value.date : null
    if (observed === expected) {
      if (step.observedBusinessDate !== observed) {
        step.observedBusinessDate = observed
        await tx.update(stepExecution).set({ observedBusinessDate: observed, reason: null, nextCheckAt: null }).where(eq(stepExecution.id, step.id))
        step.nextCheckAt = null
      }
      return undefined
    }
    step.observedBusinessDate = observed
    await a.postpone(step, r.state === 'unknown' ? `送信していません。${r.reason}` : r.state === 'pending' ? `${r.reason}。終わるまで送信しません` : observed! < expected ? `業務日付 ${expected} になるまで送信しません（現在 ${observed}）` : `業務日付が予定の ${expected} を過ぎています（現在 ${observed}）。この日付で続けるか、取り消すかを選んでください`, stateDelay(r, seen.get(step.id) as Look | undefined, this.timing), { observedBusinessDate: observed })
    return 'closed'
  }

  /** 送ったときと同じ接続先・認証。使えなくなっていれば、照会できない状態として扱い、期限で打ち切る */
  private async openSent(tx: Tx, a: Attempt, sub: Submission): Promise<PlaywrightApiClient | EngineError> {
    try {
      return await endpointClient({ db: tx, settings: this.deps.settings }, { projectId: a.row.projectId, apiBaseUrl: sub.apiBaseUrl, authSecretId: sub.authSecretId })
    } catch (err) {
      if (!(err instanceof AppError)) throw err
      return new EngineError(err.code === 'NOT_FOUND' ? '認証に使った秘密値が削除されています' : err.message)
    }
  }

  private async target(tx: Tx, a: Attempt, step: StepRow) {
    const def = a.definition(step)
    return def.kind === 'operation' ? (await loadTargets(tx, a.row.projectId, a.environmentId, [def.operationId])).get(def.operationId) : undefined
  }

  /** 接続先の枠を取り、要求IDを記録してから送る内容を返す */
  private async claim(tx: Tx, a: Attempt, step: StepRow, endpointId: string): Promise<Send | undefined> {
    if (a.row.intent !== 'RUN' || (step.nextCheckAt && step.nextCheckAt > seconds(0.5))) return undefined
    const [endpoint] = await tx.select().from(systemEndpoint).where(eq(systemEndpoint.id, endpointId)).for('update')
    const busy = (await tx.$count(stepExecution, and(eq(stepExecution.endpointId, endpointId), inArray(stepExecution.status, ['SUBMITTING', 'RUNNING'])))) + (await activeChecks(tx, endpoint!))
    if (busy >= endpoint!.maxConcurrency) {
      // 空いたときに wake が起こす。間隔待ちのままにすると、ほかの工程まで止めてしまう
      if (step.nextCheckAt) await tx.update(stepExecution).set({ nextCheckAt: null }).where(eq(stepExecution.id, step.id))
      return undefined
    }
    // 計画の上限。空いたときに、commit が計画の全ての接続先を起こす
    if (a.planId && (await planSlots(tx, a.planId, true)) <= 0) return undefined
    // 接続先が受け付けられず間隔を空けている間は、日付を確かめた工程も送らない。空いたときに wake が起こす
    const [backoff] = await tx.select({ id: stepExecution.id }).from(stepExecution).where(and(eq(stepExecution.endpointId, endpointId), eq(stepExecution.status, 'READY'), ne(stepExecution.id, step.id), gt(stepExecution.nextCheckAt, new Date()), sql`${stepExecution.observedBusinessDate} is not distinct from ${stepExecution.expectedBusinessDate}`)).limit(1)
    if (backoff) return undefined
    const reject = async (message: string): Promise<undefined> => {
      await a.fail(step, message)
      await a.commit()
    }
    const def = a.definition(step)
    if (def.kind !== 'operation') return undefined
    const [requester] = await tx.select({ disabledAt: appUser.disabledAt }).from(appUser).where(eq(appUser.id, a.row.requestedBy))
    if (requester?.disabledAt) return reject('実行した利用者が無効になったため、送信しませんでした')
    const targets = await loadTargets(tx, a.row.projectId, a.environmentId, [def.operationId])
    const problem = checkSetup({ columns: [], steps: [def] }, targets).find((f) => f.level === 'error')
    if (problem) return reject(problem.message)
    const target = targets.get(def.operationId)!

    let input: ReturnType<typeof buildInput>
    let client: PlaywrightApiClient
    try {
      input = buildInput(def.inputs, target.contract!.inputSchema, await a.resolver())
      client = await endpointClient({ db: tx, settings: this.deps.settings }, endpoint!)
    } catch (err) {
      // 秘密値を復号できない、接続先が許可されていないなど、設定を直さないと進めない
      if (!(err instanceof AppError)) throw err
      // まだ何も送っていないため、エラーにしてよい。待たせると、同じ接続先のほかの工程まで止まる
      await a.change(step, { type: 'failedLocally' }, { error: { message: err.code === 'NOT_FOUND' ? '手順が使う秘密値が削除されています' : err.message }, verdict: 'ERROR' })
      await a.commit()
      return undefined
    }
    const errors = input.issues.filter((i) => i.level === 'error')
    if (errors.length > 0) return reject(errors.map((i) => `入力 ${i.field}: ${i.message}`).join('。'))
    if (input.deferred) return reject('まだ決まらない値を使っているため、送信しませんでした')
    if (input.sensitive.length > 0 && !endpoint!.allowSensitive) return reject(`機密の値（${input.sensitive.join('、')}）を送る許可が、接続先にありません`)

    const isQuery = target.kind === 'query'
    const deadlineAt = seconds(isQuery ? this.timing.queryDeadline : this.timing.submitDeadline)
    const sent = await tx.$count(stepSubmission, eq(stepSubmission.stepExecutionId, step.id))
    const [sub] = await tx.insert(stepSubmission).values({ stepExecutionId: step.id, submissionNo: sent + 1, contractId: target.contract!.id, apiBaseUrl: endpoint!.apiBaseUrl, authSecretId: endpoint!.authSecretId, deadlineAt }).returning()
    await passTurn(tx, endpointId)
    // 待っている間に、操作の区分が直されていることがある。応答を失ったときに再送してよいかは、今の区分で決める
    step.sideEffect = target.sideEffect
    await a.change(step, { type: 'submit' }, { input: await a.mask(hide(input.input, input.sensitive)), nextCheckAt: deadlineAt, builds: await buildsAt(tx, a.row.projectId, a.environmentId, endpoint!.systemId) })
    await a.commit()
    return { kind: isQuery ? 'query' : 'submit', client, externalId: target.externalId, requestId: sub!.requestId, input: input.input }
  }

  /** 結果が分からなくなった。更新系は再送せずに止め、読取系だけ回数を限ってやり直す */
  private async lost(tx: Tx, a: Attempt, step: StepRow, event: { type: 'responseLost' | 'externalUnknown' }, reason: string): Promise<void> {
    const sent = await tx.$count(stepSubmission, eq(stepSubmission.stepExecutionId, step.id))
    if (step.sideEffect === 'read' && sent > this.timing.readRetries) {
      await a.change(step, { type: 'externalFailed' }, { error: { message: `${await a.mask(reason)}（${sent}回試しました）` }, verdict: 'ERROR' })
    } else {
      await a.change(step, event, { reason: await a.mask(reason), nextCheckAt: step.sideEffect === 'read' ? seconds(this.timing.readRetryDelay) : null })
      if (step.sideEffect === 'read') await this.deps.settings.enqueue(tx, [step.id], this.timing.readRetryDelay)
    }
    await a.commit()
  }

  /** 送信の応答を反映する。待つ間に別の処理が進めていれば捨てる */
  private async settleSubmit(tx: Tx, a: Attempt, step: StepRow, requestId: string, r: SubmitResult): Promise<void> {
    const sub = await lastSubmission(tx, step.id)
    if (sub?.requestId !== requestId) return
    // 期限の後に受付の応答が届いた。実行IDが分かったので、結果不明を解消できる
    const late = step.status === 'RECONCILE' && r.outcome === 'accepted'
    if (step.status !== 'SUBMITTING' && !late) return
    if (r.outcome === 'accepted') {
      await settle(tx, requestId, { outcome: 'accepted', externalRunId: r.runId })
      await a.change(step, { type: 'accepted' }, { nextCheckAt: seconds(this.timing.pollMin) })
      await this.deps.settings.enqueue(tx, [step.id], this.timing.pollMin)
      return a.commit()
    }
    await settle(tx, requestId, { outcome: { notAccepted: 'not_accepted', rejected: 'rejected', unknown: 'unknown' }[r.outcome] as Submission['outcome'] })
    if (r.outcome === 'unknown') return this.lost(tx, a, step, { type: 'responseLost' }, r.message)
    if (r.outcome === 'rejected') {
      await a.change(step, { type: 'rejected' }, { error: { message: r.message }, verdict: 'ERROR' })
      return a.commit()
    }
    const recent = await tx.select({ outcome: stepSubmission.outcome }).from(stepSubmission).where(eq(stepSubmission.stepExecutionId, step.id)).orderBy(desc(stepSubmission.submissionNo)).limit(10)
    const failures = recent.findIndex((s) => s.outcome !== 'not_accepted')
    const delay = Math.min(this.timing.backoffMax, this.timing.backoffMin * 2 ** ((failures < 0 ? recent.length : failures) - 1))
    await a.change(step, { type: 'notAccepted' }, { reason: `${r.message}。間隔を空けて送り直します`, nextCheckAt: seconds(delay) })
    await this.deps.settings.enqueue(tx, [step.id], delay)
    await a.commit()
  }

  private async settleQuery(tx: Tx, a: Attempt, step: StepRow, requestId: string, r: QueryResult): Promise<void> {
    const sub = await lastSubmission(tx, step.id)
    if (sub?.requestId !== requestId || step.status !== 'SUBMITTING') return
    await settle(tx, requestId, { outcome: r.outcome === 'ok' ? 'accepted' : r.outcome === 'rejected' ? 'rejected' : 'unknown' })
    if (r.outcome === 'unavailable') return this.lost(tx, a, step, { type: 'responseLost' }, r.message)
    if (r.outcome === 'ok') await a.complete(step, { type: 'externalSucceeded' }, { rows: r.rows, rowCount: r.rowCount })
    else await a.change(step, { type: r.outcome === 'rejected' ? 'rejected' : 'externalFailed' }, { error: { message: await a.mask(r.message) }, verdict: 'ERROR' })
    await a.commit()
  }

  private async settlePoll(tx: Tx, a: Attempt, step: StepRow, work: Poll, found: RunLookup | EngineError): Promise<void> {
    const sub = await lastSubmission(tx, step.id)
    if (sub?.requestId !== work.requestId || step.status !== 'RUNNING') return
    const elapsed = (Date.now() - sub.submittedAt.getTime()) / 1000
    const active = found instanceof EngineError || (found.found && (found.run.status === 'queued' || found.run.status === 'running'))
    if (active && elapsed < this.timing.externalLimit) {
      // 照会できないだけでは、結果不明とはしない
      const delay = Math.min(this.timing.pollMax, Math.max(this.timing.pollMin, elapsed / 5))
      const reason = found instanceof EngineError ? `状態を確認できません。照会を続けています（${found.message}）` : null
      await tx.update(stepExecution).set({ nextCheckAt: seconds(delay), reason }).where(eq(stepExecution.id, step.id))
      return this.deps.settings.enqueue(tx, [step.id], delay)
    }
    if (active) return this.lost(tx, a, step, { type: 'externalUnknown' }, `${Math.round(this.timing.externalLimit / 60)}分を過ぎても終わらないため、結果を確認できません`)
    if (!found.found) return this.lost(tx, a, step, { type: 'externalUnknown' }, '接続先に実行の記録がありません。実行されたかどうかは分かりません')
    const { run } = found
    await settle(tx, work.requestId, { externalSteps: await a.mask(run.steps) })
    await recordArtifacts(tx, a, step, run.artifacts)
    if (run.status === 'interrupted') return this.lost(tx, a, step, { type: 'externalUnknown' }, '接続先が再起動し、実行が中断しました')
    if (run.status === 'passed') await a.complete(step, { type: 'externalSucceeded' }, run.data ?? {})
    else await a.change(step, { type: 'externalFailed' }, { error: await a.mask(failure(run)), verdict: 'ERROR' })
    await a.commit()
  }

  /** 待っている工程も開いている画面もない確認を、終わりまで進める。接続先の枠を早く空け、次に必要なときに結果を使えるようにする */
  follow(): Promise<number> {
    return followChecks(this.deps, this.timing.checkFollow)
  }

  /** 予定を過ぎた工程と、起こされていない待ち工程を拾い直す。ジョブやWorkerが失われても、正本から回復する */
  async sweep(): Promise<number> {
    const { db, settings } = this.deps
    const due = await db.transaction(async (tx) => {
      const rows = await tx.select({ id: stepExecution.id }).from(stepExecution).where(and(lt(stepExecution.nextCheckAt, seconds(-this.timing.sweepGrace)), sql`(${stepExecution.nextCheckAt} < ${seconds(-this.timing.waitGrace).toISOString()}::timestamptz or not ${HELD})`)).orderBy(stepExecution.nextCheckAt).limit(500).for('update', { skipLocked: true })
      if (rows.length === 0) return 0
      await tx.update(stepExecution).set({ nextCheckAt: sql`case when ${HELD} then ${new Date().toISOString()}::timestamptz when ${stepExecution.status} = 'READY' then null else ${seconds(this.timing.submitDeadline).toISOString()}::timestamptz end` }).where(inArray(stepExecution.id, rows.map((r) => r.id)))
      await settings.enqueue(tx, rows.map((r) => r.id))
      return rows.length
    })
    const waiting = await db.selectDistinct({ id: stepExecution.endpointId }).from(stepExecution).where(and(eq(stepExecution.status, 'READY'), sql`${stepExecution.endpointId} is not null`))
    for (const { id } of waiting) await db.transaction((tx) => wake(tx, settings, id!))
    return due
  }

  /** 想定外の例外。工程を放置せず、理由を示して少し後にやり直す。同じ失敗を繰り返すときは、接続先を占有し続けないよう終わらせる */
  async postpone(stepId: string): Promise<void> {
    await this.locked(stepId, async (tx, a, step) => {
      // 待機は、外部に影響を与えないため、そのまま続ける
      if (step.status !== 'READY' && step.status !== 'RUNNING' && step.status !== 'WAITING') return
      if (step.status === 'READY' && step.reason === INTERNAL) {
        await a.change(step, { type: 'failedLocally' }, { error: { message: '内部エラーのため、送信していません。管理者に連絡してください' }, verdict: 'ERROR' })
        return a.commit()
      }
      const sub = step.status === 'RUNNING' ? await lastSubmission(tx, stepId) : undefined
      if (sub && Date.now() - sub.submittedAt.getTime() > this.timing.externalLimit * 1000) return this.lost(tx, a, step, { type: 'externalUnknown' }, '接続先の結果を、内部エラーのため記録できませんでした')
      await tx.update(stepExecution).set({ reason: INTERNAL, nextCheckAt: seconds(this.timing.postponeDelay) }).where(eq(stepExecution.id, stepId))
    })
  }
}

const lastSubmission = async (tx: Tx, stepId: string): Promise<Submission | undefined> =>
  (await tx.select().from(stepSubmission).where(eq(stepSubmission.stepExecutionId, stepId)).orderBy(desc(stepSubmission.submissionNo)).limit(1))[0]
const settle = async (tx: Tx, requestId: string, patch: Partial<Submission>): Promise<void> =>
  void (await tx.update(stepSubmission).set({ settledAt: new Date(), ...patch }).where(eq(stepSubmission.requestId, requestId)))

/** 機密の項目は、短い値も含めて項目ごと伏せる */
function hide(input: Record<string, unknown>, paths: readonly string[], prefix = ''): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).map(([k, v]) => {
    const path = prefix + k
    if (paths.includes(path)) return [k, MASK]
    return [k, typeof v === 'object' && v !== null && !Array.isArray(v) ? hide(v as Record<string, unknown>, paths, `${path}.`) : v]
  }))
}

function failure(run: EngineRun): { message: string; at?: string } {
  const at = run.steps.find((s) => s.status === 'failed')?.name
  return { message: plainText(run.error?.message ?? '接続先の処理が失敗しました'), ...(at && { at }) }
}
