/**
 * 工程・試行の状態遷移。設計の正本は docs/design/execution.md。
 * 副作用を持たない純粋関数とし、DB更新・ジョブ登録は呼び出し側が同一トランザクションで行う。
 */

export type StepStatus =
  | 'BLOCKED' // 前工程の完了待ち
  | 'READY' // 起動可能
  | 'SUBMITTING' // 要求IDを保存済み。外部が受け付けたかは未確認
  | 'RUNNING' // 外部run IDを保存済み。照会中
  | 'WAITING' // 待機条件または人の確認待ち
  | 'RECONCILE' // 外部での実行有無が不明。照合が必要
  | 'COMPLETED'
  | 'ERROR'
  | 'SKIPPED'
  | 'CANCELLED'

/** 操作が業務データを変更するか。未分類は write として扱う */
export type SideEffect = 'read' | 'write' | 'unclassified'

export type Verdict = 'PASS' | 'FAIL' | 'ERROR' | 'SKIP' | 'PENDING' | 'REVIEW'

export type StepEvent =
  | { type: 'dependenciesMet' }
  | { type: 'branchNotTaken' }
  | { type: 'submit' }
  | { type: 'startWaiting' }
  /** 自システム内で完結する工程(変数設定・検証)の完了 */
  | { type: 'finishedLocally' }
  /** 送る前に続けられないと分かった。前工程の出力がない、送信の許可がないなど */
  | { type: 'failedLocally' }
  | { type: 'accepted' }
  /** 外部が「受け付けていない」と明確に答えた(キュー満杯の503など) */
  | { type: 'notAccepted' }
  /** 入力不正など、再送しても成功しない拒否 */
  | { type: 'rejected' }
  /** 送信後に応答を得られなかった(切断・タイムアウト・Worker停止) */
  | { type: 'responseLost' }
  | { type: 'externalSucceeded' }
  | { type: 'externalFailed' }
  /** 外部側の再起動で中断された、または照会先に記録がない */
  | { type: 'externalUnknown' }
  | { type: 'conditionMet' }
  | { type: 'waitFailed' }
  | { type: 'reconciledDone' }
  | { type: 'reconciledNotExecuted' }
  | { type: 'reconcileFailed' }
  /** 利用者による工程の再試行。confirmedNotExecuted は「業務データが未登録」と人が確認したことを表す */
  | { type: 'retry'; confirmedNotExecuted: boolean }
  | { type: 'cancel' }

export interface StepState {
  status: StepStatus
  sideEffect: SideEffect
  /** ERROR のうち、業務データが更新された可能性を否定できないもの */
  outcomeUncertain: boolean
}

export class InvalidTransitionError extends Error {
  constructor(
    readonly status: StepStatus,
    readonly event: StepEvent['type'],
    detail?: string,
  ) {
    super(`工程状態 ${status} でイベント ${event} は受け付けられません${detail ? `: ${detail}` : ''}`)
    this.name = 'InvalidTransitionError'
  }
}

export function initialStep(sideEffect: SideEffect): StepState {
  return { status: 'BLOCKED', sideEffect, outcomeUncertain: false }
}

export function transition(state: StepState, event: StepEvent): StepState {
  const to = (status: StepStatus, outcomeUncertain = false): StepState => ({ ...state, status, outcomeUncertain })
  const isWrite = state.sideEffect !== 'read'

  switch (state.status) {
    case 'BLOCKED':
      if (event.type === 'dependenciesMet') return to('READY')
      if (event.type === 'branchNotTaken') return to('SKIPPED')
      if (event.type === 'cancel') return to('CANCELLED')
      break
    case 'READY':
      if (event.type === 'submit') return to('SUBMITTING')
      if (event.type === 'startWaiting') return to('WAITING')
      if (event.type === 'finishedLocally') return to('COMPLETED')
      if (event.type === 'failedLocally') return to('ERROR')
      if (event.type === 'cancel') return to('CANCELLED')
      break
    case 'SUBMITTING':
      if (event.type === 'accepted') return to('RUNNING')
      if (event.type === 'notAccepted') return to('READY')
      if (event.type === 'rejected') return to('ERROR')
      // 名前付きクエリは同期で結果が返り、RUNNING を経ない
      if (event.type === 'externalSucceeded') return to('COMPLETED')
      if (event.type === 'externalFailed') return to('ERROR', isWrite)
      // 更新系は再送しない。読取系だけ自動で再試行できる
      if (event.type === 'responseLost') return isWrite ? to('RECONCILE', true) : to('READY')
      break
    case 'RUNNING':
      if (event.type === 'externalSucceeded') return to('COMPLETED')
      if (event.type === 'externalFailed') return to('ERROR', isWrite)
      if (event.type === 'externalUnknown') return isWrite ? to('RECONCILE', true) : to('READY')
      break
    case 'WAITING':
      if (event.type === 'conditionMet') return to('COMPLETED')
      if (event.type === 'waitFailed') return to('ERROR')
      if (event.type === 'cancel') return to('CANCELLED')
      break
    case 'RECONCILE':
      // 応答消失後に要求IDで照会し、実行中と判明した場合
      if (event.type === 'accepted') return to('RUNNING')
      if (event.type === 'reconciledDone') return to('COMPLETED')
      if (event.type === 'reconciledNotExecuted') return to('READY')
      if (event.type === 'reconcileFailed') return to('ERROR', true)
      if (event.type === 'cancel') return to('CANCELLED', true)
      break
    case 'ERROR':
      if (event.type === 'retry') {
        if (state.outcomeUncertain && !event.confirmedNotExecuted) {
          throw new InvalidTransitionError(state.status, event.type, '業務データが更新された可能性があり、確認が必要です')
        }
        return to('READY')
      }
      break
    case 'COMPLETED':
    case 'SKIPPED':
    case 'CANCELLED':
      break
  }
  throw new InvalidTransitionError(state.status, event.type)
}

export type AttemptStatus =
  | 'READY'
  | 'RUNNING'
  | 'WAITING'
  | 'RECONCILE'
  | 'PAUSING'
  | 'PAUSED'
  | 'CANCELLING'
  | 'CANCELLED'
  | 'COMPLETED'
  | 'ERROR'

/** 利用者の指示。実際に止まったかどうかは工程の状態から導く */
export type ControlIntent = 'RUN' | 'PAUSE' | 'CANCEL'

const isExternal = (s: StepStatus): boolean => s === 'SUBMITTING' || s === 'RUNNING'
const isTerminal = (s: StepStatus): boolean =>
  s === 'COMPLETED' || s === 'SKIPPED' || s === 'CANCELLED' || s === 'ERROR'

/** 試行の状態は保存済みの指示と工程状態から導く。二重に管理しないため矛盾しない */
export function deriveAttemptStatus(intent: ControlIntent, steps: readonly StepStatus[]): AttemptStatus {
  const has = (s: StepStatus): boolean => steps.includes(s)
  const externalActive = steps.some(isExternal)

  if (intent === 'CANCEL') return externalActive ? 'CANCELLING' : 'CANCELLED'
  if (steps.length > 0 && steps.every(isTerminal)) return has('ERROR') ? 'ERROR' : 'COMPLETED'
  if (intent === 'PAUSE') return externalActive ? 'PAUSING' : 'PAUSED'
  if (has('RECONCILE')) return 'RECONCILE'
  if (externalActive) return 'RUNNING'
  // ERRORの後続は起動しない。並列する他の経路が動いていれば上でRUNNINGになる
  if (has('READY')) return steps.some((s) => s !== 'READY' && s !== 'BLOCKED') ? 'RUNNING' : 'READY'
  if (has('WAITING')) return 'WAITING'
  if (has('ERROR')) return 'ERROR'
  return 'READY'
}

/** 確認済みの不一致を実行エラーで隠さないため FAIL を最優先にする */
const VERDICT_PRIORITY: readonly Verdict[] = ['FAIL', 'ERROR', 'REVIEW', 'PENDING', 'PASS', 'SKIP']

export function aggregateVerdict(verdicts: readonly Verdict[]): Verdict {
  return VERDICT_PRIORITY.find((v) => verdicts.includes(v)) ?? 'PENDING'
}
