import { describe, expect, it } from 'vitest'
import {
  aggregateVerdict,
  deriveAttemptStatus,
  initialStep,
  InvalidTransitionError,
  type SideEffect,
  type StepEvent,
  type StepState,
  type StepStatus,
  transition,
} from './execution-state.js'

const at = (status: StepStatus, sideEffect: SideEffect = 'write', outcomeUncertain = false): StepState => ({
  status,
  sideEffect,
  outcomeUncertain,
})

describe('transition', () => {
  it('更新操作の応答が消失したら再送せず照合に移る(AT-07)', () => {
    expect(transition(at('SUBMITTING'), { type: 'responseLost' })).toEqual(at('RECONCILE', 'write', true))
    expect(transition(at('RUNNING'), { type: 'externalUnknown' })).toEqual(at('RECONCILE', 'write', true))
  })

  it('読取操作の応答消失は再試行できる', () => {
    expect(transition(at('SUBMITTING', 'read'), { type: 'responseLost' }).status).toBe('READY')
    expect(transition(at('RUNNING', 'read'), { type: 'externalUnknown' }).status).toBe('READY')
  })

  it('送る前に失敗した更新操作は、更新された可能性を残さない', () => {
    expect(transition(at('READY'), { type: 'failedLocally' })).toEqual(at('ERROR'))
    expect(() => transition(at('SUBMITTING'), { type: 'failedLocally' })).toThrow(InvalidTransitionError)
  })

  it('副作用が未分類の操作は、更新操作と同じく再送しない', () => {
    expect(transition(at('SUBMITTING', 'unclassified'), { type: 'responseLost' }).status).toBe('RECONCILE')
    expect(transition(at('RUNNING', 'unclassified'), { type: 'externalFailed' }).outcomeUncertain).toBe(true)
  })

  it('同期で結果が返る名前付きクエリは RUNNING を経ずに終わる', () => {
    expect(transition(at('SUBMITTING', 'read'), { type: 'externalSucceeded' })).toEqual(at('COMPLETED', 'read'))
    expect(transition(at('SUBMITTING', 'read'), { type: 'externalFailed' })).toEqual(at('ERROR', 'read'))
  })

  it('照合後は「実行済み」なら再送せず完了、「未実行」と確定したときだけ再送可能にする', () => {
    expect(transition(at('RECONCILE'), { type: 'reconciledDone' }).status).toBe('COMPLETED')
    expect(transition(at('RECONCILE'), { type: 'reconciledNotExecuted' }).status).toBe('READY')
  })

  it('途中で失敗した更新操作は、未登録の確認なしに再試行できない', () => {
    const failed = transition(at('RUNNING'), { type: 'externalFailed' })
    expect(failed).toEqual(at('ERROR', 'write', true))
    expect(() => transition(failed, { type: 'retry', confirmedNotExecuted: false })).toThrow(InvalidTransitionError)
    expect(transition(failed, { type: 'retry', confirmedNotExecuted: true })).toEqual(at('READY'))
  })

  it('外部処理中の取消は受け付けない(結果が確定してから取消済みにする)', () => {
    for (const s of ['SUBMITTING', 'RUNNING'] as const) {
      expect(() => transition(at(s), { type: 'cancel' })).toThrow(InvalidTransitionError)
    }
  })

  it('更新操作は、未実行の確定・受付拒否・明示確認のいずれかを経ずに SUBMITTING へ二度入らない', () => {
    // 全状態×全イベントを探索し、再送につながる遷移を列挙する
    const statuses: StepStatus[] = [
      'BLOCKED', 'READY', 'SUBMITTING', 'RUNNING', 'WAITING', 'RECONCILE', 'COMPLETED', 'ERROR', 'SKIPPED', 'CANCELLED',
    ]
    const events: StepEvent[] = [
      { type: 'dependenciesMet' }, { type: 'branchNotTaken' }, { type: 'submit' }, { type: 'startWaiting' },
      { type: 'finishedLocally' }, { type: 'accepted' }, { type: 'notAccepted' }, { type: 'rejected' },
      { type: 'responseLost' }, { type: 'externalSucceeded' }, { type: 'externalFailed' }, { type: 'externalUnknown' },
      { type: 'conditionMet' }, { type: 'waitFailed' }, { type: 'reconciledDone' }, { type: 'reconciledNotExecuted' },
      { type: 'reconcileFailed' }, { type: 'retry', confirmedNotExecuted: false },
      { type: 'retry', confirmedNotExecuted: true }, { type: 'cancel' },
    ]
    const resend: string[] = []
    for (const s of statuses.filter((x) => x !== 'READY')) {
      for (const e of events) {
        try {
          if (transition(at(s, 'write', s === 'ERROR'), e).status === 'READY') resend.push(`${s}:${JSON.stringify(e)}`)
        } catch (err) {
          expect(err).toBeInstanceOf(InvalidTransitionError)
        }
      }
    }
    expect(resend).toEqual([
      'BLOCKED:{"type":"dependenciesMet"}',
      'SUBMITTING:{"type":"notAccepted"}',
      'RECONCILE:{"type":"reconciledNotExecuted"}',
      'ERROR:{"type":"retry","confirmedNotExecuted":true}',
    ])
  })

  it('分岐で選ばれなかった工程はSKIPPEDになる', () => {
    expect(transition(initialStep('write'), { type: 'branchNotTaken' }).status).toBe('SKIPPED')
  })
})

describe('deriveAttemptStatus', () => {
  it.each([
    ['RUN', ['READY', 'BLOCKED'], 'READY'],
    ['RUN', ['COMPLETED', 'READY'], 'RUNNING'],
    ['RUN', ['COMPLETED', 'WAITING', 'BLOCKED'], 'WAITING'],
    ['RUN', ['RUNNING', 'WAITING'], 'RUNNING'],
    ['RUN', ['RECONCILE', 'RUNNING'], 'RECONCILE'],
    ['RUN', ['COMPLETED', 'SKIPPED'], 'COMPLETED'],
    ['RUN', ['ERROR', 'BLOCKED'], 'ERROR'],
    ['PAUSE', ['RUNNING', 'BLOCKED'], 'PAUSING'],
    ['PAUSE', ['WAITING', 'BLOCKED'], 'PAUSED'],
    ['PAUSE', ['COMPLETED', 'COMPLETED'], 'COMPLETED'],
    ['CANCEL', ['RUNNING', 'CANCELLED'], 'CANCELLING'],
    ['CANCEL', ['COMPLETED', 'CANCELLED'], 'CANCELLED'],
  ] as const)('%s %j → %s', (intent, steps, expected) => {
    expect(deriveAttemptStatus(intent, steps)).toBe(expected)
  })
})

describe('aggregateVerdict', () => {
  it('未実行が残っていてもFAILを隠さず、全てSKIPならSKIPにする', () => {
    expect(aggregateVerdict(['PASS', 'PENDING', 'FAIL'])).toBe('FAIL')
    expect(aggregateVerdict(['PASS', 'FAIL', 'ERROR'])).toBe('FAIL')
    expect(aggregateVerdict(['PASS', 'SKIP'])).toBe('PASS')
    expect(aggregateVerdict(['SKIP', 'SKIP'])).toBe('SKIP')
    expect(aggregateVerdict([])).toBe('PENDING')
  })
})
