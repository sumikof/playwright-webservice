import { type Binding, conditionOf, type Rule, type StepDef, tokyoTime, type WaitCheck, waitChecks, waitMet } from '@pws/shared'
import { and, asc, eq, gte, sql } from 'drizzle-orm'
import { appUser, externalSignal, systemEndpoint, waitCondition } from '../db/schema/index.js'
import type { QueryResult } from '../engine/client.js'
import type { Tx } from '../service/context.js'
import { endpointClient } from '../service/environments.js'
import { AppError } from '../service/errors.js'
import { loadTargets } from '../service/preflight.js'
import { ANY_AGE, type Look, observe, type Reading, readState, type Wanted } from '../service/state.js'
import { buildInput } from '../verify/input.js'
import { type Attempt, limit, type StepRow } from './attempt.js'
import type { EngineDeps } from './engine.js'

type WaitDef = StepDef & { kind: 'wait' | 'manual' }
type Row = typeof waitCondition.$inferSelect
/** 評価の根拠。画面にそのまま示す */
export interface Evidence { message: string; output?: unknown; signalId?: string; result?: 'ok' | 'ng'; comment?: string }
/** 通信して調べること。トランザクションの外で行う */
export interface Need { key: string; run: () => Promise<QueryResult | Look> }
export type Seen = Map<string, QueryResult | Look>

interface StateTiming { statePoll: number; screenPoll: number; checkPoll: number; checkWait: number }
/** 状態を次に調べるまでの秒数 */
export const stateDelay = (r: Reading, look: Look | undefined, t: StateTiming): number =>
  r.state === 'pending' || (r.state === 'unknown' && look?.state === 'pending') ? (look?.state === 'pending' && !look.drove ? t.checkWait : t.checkPoll) : 'screen' in r && r.screen ? t.screenPoll : t.statePoll

const dayOf = (a: Attempt, kind: 'business' | 'planned', n: number): string => {
  const days = kind === 'business' ? a.row.businessDays : a.row.plannedDays
  const day = days?.[n]
  if (!day) throw new AppError('INVALID_STATE', `D${n} の日付が決まっていません`)
  return day
}

/** 日付や参照を値にして、待つ条件を保存する。この後に値が変わっても、条件は動かさない */
export async function openWait(tx: Tx, a: Attempt, step: StepRow, def: WaitDef): Promise<void> {
  const resolve = await a.resolver()
  const deadlineAt = def.deadline ? tokyoTime(dayOf(a, 'planned', def.deadline.day), def.deadline.time) : null
  const configOf = (c: WaitCheck): object | string => {
    switch (c.kind) {
      case 'datetime': return { at: tokyoTime(dayOf(a, 'planned', c.day), c.time).toISOString() }
      case 'business_date': return { date: dayOf(a, 'business', c.day) }
      case 'batch': return { key: c.key, date: dayOf(a, 'business', c.day) }
      case 'query': return { operationId: c.operationId }
      case 'manual': return { label: c.label }
      case 'signal': {
        const r = resolve(c.key)
        if (r.state !== 'ok') return `通知のキー: ${r.state === 'missing' ? r.message : '値が決まりません'}`
        if (r.sensitive) return '通知のキーに、機密の値は使えません'
        return 'v' in r.value && typeof r.value.v !== 'object' && String(r.value.v) ? { key: String(r.value.v) } : '通知のキーが空です'
      }
    }
  }
  const checks = waitChecks(conditionOf(def))
  const configs = checks.map(configOf)
  const problem = configs.find((c) => typeof c === 'string')
  if (problem) return a.fail(step, problem)
  // やり直したときは、前の待機の記録を置き換える
  await tx.delete(waitCondition).where(eq(waitCondition.stepExecutionId, step.id))
  await tx.insert(waitCondition).values(checks.map((c, position) => ({ stepExecutionId: step.id, position, kind: c.kind, config: configs[position]!, deadlineAt })))
  await a.change(step, { type: 'startWaiting' }, { nextCheckAt: new Date(Date.now() + 60_000) })
  a.due.add(step.id)
}

export const loadWaits = (tx: Tx, stepId: string): Promise<Row[]> => tx.select().from(waitCondition).where(eq(waitCondition.stepExecutionId, stepId)).orderBy(asc(waitCondition.position))

interface Result { met: boolean; evidence: Evidence; /** 次に調べるまでの秒数。人や通知を待つだけなら undefined */ again?: number | undefined }
const hhmm = (at: Date): string => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(at)
const SOURCE = { query: '照会', manual: '手動登録', notification: '通知', api: 'API', screen: '画面' }

/**
 * 条件を調べ、成り立てば工程を完了させる。通信が要るときは、その内容を返す(seen に結果を入れて、もう一度呼ぶ)。
 * 一度成り立った条件は、根拠とともに残し、後で戻っても取り消さない。
 */
export async function evaluateWait(tx: Tx, deps: EngineDeps, a: Attempt, step: StepRow, seen: Seen, timing: StateTiming & { stateTtl: number; screenTtl: number; signalPoll: number }): Promise<Need[]> {
  const def = a.definition(step) as WaitDef
  const condition = conditionOf(def)
  const checks = waitChecks(condition)
  const rows = await loadWaits(tx, step.id)
  const needs: Need[] = []
  const results = new Map<Row, Result>()
  let failure: string | undefined
  let output: unknown

  for (const row of rows.filter((r) => !r.satisfiedAt)) {
    const check = checks[row.position]!
    const config = row.config as { at: string; date: string; key: string }
    if (check.kind === 'datetime') {
      const at = new Date(config.at)
      const left = (at.getTime() - Date.now()) / 1000
      results.set(row, { met: left <= 0, evidence: { message: `${hhmm(at)} ${left <= 0 ? 'を過ぎました' : 'まで待ちます'}` }, again: Math.min(Math.max(left, 1), 3600) })
    } else if (check.kind === 'business_date' || check.kind === 'batch') {
      const wanted: Wanted = check.kind === 'batch' ? { kind: 'batch', key: config.key, date: config.date } : { kind: 'business_date', key: '' }
      const r = await readState(tx, a.environmentId, wanted, seen.has(row.id) ? ANY_AGE : { query: timing.stateTtl, screen: timing.screenTtl })
      if (r.state === 'stale' || (r.state === 'pending' && !seen.has(row.id))) {
        needs.push({ key: row.id, run: () => observe(deps, r.sourceId, wanted.date, { maxAge: timing.screenTtl }) })
        continue
      }
      const from = r.state === 'known' ? `（${SOURCE[r.source]} ${hhmm(r.observedAt)}）` : ''
      const [met, message] = r.state === 'unknown' || r.state === 'pending' ? [false, r.reason]
        : check.kind === 'batch' ? [!!r.value.done, `${config.date} の「${config.key}」は ${r.value.status}${from}`]
          : [r.value.date >= config.date, `業務日付 ${r.value.date}${r.value.date >= config.date ? '' : `。${config.date} になるまで待ちます`}${from}`]
      results.set(row, { met, evidence: { message }, again: stateDelay(r, seen.get(row.id) as Look | undefined, timing) })
    } else if (check.kind === 'signal') {
      // 前回の実行への通知で進まないよう、この試行が始まった後のものだけを使う。
      // 先に終わった待機が使った通知は、翌日の同じ名前の通知とみなさない。同時に待っている工程どうしは、同じ通知で進める
      const [hit] = await tx.select().from(externalSignal).where(and(eq(externalSignal.environmentId, a.environmentId), eq(externalSignal.key, config.key), gte(externalSignal.receivedAt, a.row.createdAt), sql`not exists (select 1 from ${waitCondition} w where w.step_execution_id = any(${sql.param(a.steps.map((s) => s.id))}::uuid[]) and w.satisfied_at <= ${step.startedAt!.toISOString()}::timestamptz and w.last_evidence->>'signalId' = ${externalSignal.id}::text)`)).orderBy(asc(externalSignal.receivedAt)).limit(1)
      results.set(row, hit ? { met: true, evidence: { message: `「${config.key}」の通知を受けました（${hhmm(hit.receivedAt)}）`, signalId: hit.id, output: await a.mask(hit.payload) } } : { met: false, evidence: { message: `「${config.key}」の通知を待っています` }, again: timing.signalPoll })
    } else if (check.kind === 'query') {
      if (!seen.has(row.id)) {
        const need = await queryNeed(tx, deps, a, row.id, check)
        if (typeof need === 'string') failure = need
        else needs.push(need)
        continue
      }
      const r = seen.get(row.id) as QueryResult
      if (r.outcome === 'rejected') failure = `照会が受け付けられませんでした: ${r.message}`
      else if (r.outcome !== 'ok') results.set(row, { met: false, evidence: { message: `照会できません。続けて試します（${await a.mask(r.message)}）` }, again: timing.statePoll })
      else {
        const found = { rows: r.rows, rowCount: r.rowCount }
        const verdict = await a.judge(step, check.until as Rule, found)
        const met = verdict.verdict === 'PASS'
        results.set(row, { met, evidence: await a.mask({ message: verdict.reason || `${r.rowCount}件`, output: limit(found) }), again: timing.statePoll })
        if (met) output = found
      }
    }
  }
  if (failure) {
    await a.change(step, { type: 'waitFailed' }, { error: { message: await a.mask(failure) }, verdict: 'ERROR' })
    await a.commit()
    return []
  }
  if (needs.length > 0) return needs

  const now = new Date()
  for (const [row, r] of results) {
    Object.assign(row, { satisfiedAt: r.met ? now : null, lastEvaluatedAt: now, lastEvidence: r.evidence, evaluationCount: row.evaluationCount + 1 })
    await tx.update(waitCondition).set({ satisfiedAt: row.satisfiedAt, lastEvaluatedAt: now, lastEvidence: r.evidence, evaluationCount: row.evaluationCount }).where(eq(waitCondition.id, row.id))
  }
  if (waitMet(condition, rows.map((r) => !!r.satisfiedAt))) {
    await finishWait(a, step, def, rows, output)
    await a.commit()
    return []
  }
  const open = rows.filter((r) => !r.satisfiedAt)
  const again = open.flatMap((r) => results.get(r)?.again ?? [])
  const reason = open.map((r) => (r.lastEvidence as Evidence | null)?.message ?? (r.config as { label?: string }).label ?? '').filter(Boolean).join(' / ').slice(0, 1000)
  await a.postpone(step, reason, again.length > 0 ? Math.min(...again) : undefined)
  return []
}

/** 照会の結果、または人の判断を、工程の出力にする */
export async function finishWait(a: Attempt, step: StepRow, def: WaitDef, rows: readonly Row[], fresh?: unknown): Promise<void> {
  if (def.kind === 'manual') {
    const { result, comment } = rows.find((r) => r.kind === 'manual')!.lastEvidence as Evidence
    return a.complete(step, { type: 'conditionMet' }, { result, comment }, result === 'ng' ? 'FAIL' : 'PASS')
  }
  const last = rows.findLast((r) => r.satisfiedAt && (r.lastEvidence as Evidence | null)?.output !== undefined)
  await a.complete(step, { type: 'conditionMet' }, fresh ?? (last?.lastEvidence as Evidence | undefined)?.output)
}

async function queryNeed(tx: Tx, deps: EngineDeps, a: Attempt, key: string, check: WaitCheck & { kind: 'query' }): Promise<Need | string> {
  const [requester] = await tx.select({ disabledAt: appUser.disabledAt }).from(appUser).where(eq(appUser.id, a.row.requestedBy))
  if (requester?.disabledAt) return '実行した利用者が無効になったため、照会を止めました'
  const target = (await loadTargets(tx, a.row.projectId, a.environmentId, [check.operationId])).get(check.operationId)
  if (!target?.endpoint?.enabled || !target.available || target.kind !== 'query') return '待機に使う照会が、この環境で使えません'
  const built = buildInput(check.inputs as Record<string, Binding>, target.contract!.inputSchema, await a.resolver())
  const errors = built.issues.filter((i) => i.level === 'error')
  if (errors.length > 0) return errors.map((i) => `入力 ${i.field}: ${i.message}`).join('。')
  if (built.deferred) return 'まだ決まらない値を使っているため、照会できません'
  if (built.sensitive.length > 0 && !target.endpoint.allowSensitive) return `機密の値（${built.sensitive.join('、')}）を送る許可が、接続先にありません`
  const [endpoint] = await tx.select().from(systemEndpoint).where(eq(systemEndpoint.id, target.endpoint.id))
  try {
    const client = await endpointClient({ db: tx, settings: deps.settings }, endpoint!)
    return { key, run: () => client.runQuery(target.externalId, built.input) }
  } catch (err) {
    if (err instanceof AppError) return err.message
    throw err
  }
}
