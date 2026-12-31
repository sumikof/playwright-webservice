import { type AttemptStatus, type ControlIntent, deriveAttemptStatus, type StepEvent, type StepStatus, transition } from '@pws/shared'
import { type ReactNode, useState } from 'react'
import { VerdictBadge } from '../Verdict'
import { Panes, Workspace } from '../workspace/Workspace'
import { DAYS, PATTERNS, type Pattern, type ScenarioStep } from './mock'

const STEP_TEXT: Record<StepStatus, string> = {
  BLOCKED: '前工程待ち', READY: '開始可能', SUBMITTING: '送信中', RUNNING: '実行中', WAITING: '条件待ち',
  RECONCILE: '結果確認が必要', COMPLETED: '完了', ERROR: 'エラー', SKIPPED: '対象外', CANCELLED: '取消済み',
}
const ATTEMPT_TEXT: Record<AttemptStatus, string> = {
  READY: '開始前', RUNNING: '実行中', WAITING: '待機中', RECONCILE: '結果確認が必要', PAUSING: '中断処理中', PAUSED: '中断中',
  CANCELLING: '取消処理中', CANCELLED: '取消済み', COMPLETED: '完了', ERROR: 'エラーで停止',
}

/** 【モック】業務シナリオの表示と操作の評価用。状態遷移だけは製品と同じ状態機械を使う */
export function ScenarioWorkspace(): ReactNode {
  const [patterns, setPatterns] = useState<Pattern[]>(PATTERNS)
  const [patternId, setPatternId] = useState('p1')
  const [stepId, setStepId] = useState('link')
  const pattern = patterns.find((p) => p.id === patternId)!
  const step = pattern.steps.find((s) => s.id === stepId)!
  const status = deriveAttemptStatus(pattern.intent, pattern.steps.map((s) => s.status))

  const update = (fn: (p: Pattern) => Pattern): void => setPatterns((list) => list.map((p) => (p.id === patternId ? fn(p) : p)))
  const setIntent = (intent: ControlIntent): void =>
    update((p) => ({
      ...p, intent,
      steps: intent === 'CANCEL' ? p.steps.map((s) => (['BLOCKED', 'READY', 'WAITING', 'RECONCILE'].includes(s.status) ? { ...s, status: 'CANCELLED', verdict: 'SKIP' } : s)) : p.steps,
    }))
  const fire = (event: StepEvent, outputs: Record<string, string> = {}): void =>
    update((p) => {
      const i = p.steps.findIndex((s) => s.id === stepId)
      const next = p.steps.map((s, k): ScenarioStep => {
        if (k === i) {
          const status2 = transition({ status: s.status, sideEffect: 'write', outcomeUncertain: false }, event).status
          const { reason: _, ...rest } = s
          return { ...rest, status: status2, verdict: status2 === 'COMPLETED' ? (s.kind === '待機' ? 'SKIP' : 'PASS') : s.verdict }
        }
        return k === i + 1 && s.status === 'BLOCKED' && event.type !== 'reconciledNotExecuted' ? { ...s, status: 'READY' } : s
      })
      return { ...p, steps: next, variables: { ...p.variables, ...outputs } }
    })
  const assign = (field: string, source: string): void =>
    update((p) => ({ ...p, steps: p.steps.map((s) => (s.id === stepId ? { ...s, inputs: { ...s.inputs, [field]: source } } : s)) }))

  const before = pattern.steps.slice(0, pattern.steps.indexOf(step))
  const sources = before.flatMap((s) => s.outputs.map((o) => ({ value: `${s.id}.${o}`, label: `${s.name} の ${o}` })))
  const done = status === 'CANCELLED' || status === 'COMPLETED'

  return (
    <Workspace
      storageKey="scenario"
      left={
        <div role="tree" aria-label="業務パターン">
          <div className="tree-item head">受注〜売上（3営業日）</div>
          {patterns.map((p) => (
            <button key={p.id} role="treeitem" aria-selected={p.id === patternId} className={`tree-item ${p.id === patternId ? 'on' : ''}`} style={{ paddingLeft: 22 }}
              onClick={() => { setPatternId(p.id); setStepId(p.steps.find((s) => ['WAITING', 'RECONCILE'].includes(s.status))?.id ?? p.steps[0]!.id) }}>
              <span>{p.name}</span>
            </button>
          ))}
        </div>
      }
    ><Panes
      center={
        <>
          <div className="bar">
            <b className="spec-name">{pattern.name}</b>
            <span className={`st st-${status}`}>{ATTEMPT_TEXT[status]}</span>
            <span className="sep" />
            {pattern.intent === 'PAUSE'
              ? <button className="primary" onClick={() => setIntent('RUN')}>再開</button>
              : <button onClick={() => setIntent('PAUSE')} disabled={done}>中断</button>}
            <button onClick={() => setIntent('CANCEL')} disabled={done}>取消</button>
            <span className="muted">中断は続きから再開できます。取消は再開できません</span>
          </div>
          <div className="flow">
            <table>
              <thead><tr><th style={{ width: 46 }}>順</th><th>工程</th><th style={{ width: 70 }}>種類</th><th style={{ width: 112 }}>状態</th><th style={{ width: 80 }}>判定</th><th style={{ width: 92 }}>予定</th><th style={{ width: 92 }}>完了</th><th>引継ぎ</th></tr></thead>
              {DAYS.map((d) => (
                <tbody key={d.offset}>
                  <tr className="day"><th colSpan={8}>第{d.offset + 1}営業日　業務日付 {d.businessDate}　<span>実施日 {d.realDate}</span></th></tr>
                  {pattern.steps.map((s, i) => s.day === d.offset && (
                    <tr key={s.id} className={s.id === stepId ? 'on' : ''} onClick={() => setStepId(s.id)}>
                      <td className="num">{i + 1}</td>
                      <td><button className="link" onClick={() => setStepId(s.id)}>{s.name}</button></td>
                      <td>{s.kind}</td><td><span className={`st st-${s.status}`}>{STEP_TEXT[s.status]}</span></td>
                      <td><VerdictBadge verdict={s.verdict} /></td><td>{s.plannedAt}</td><td>{s.finishedAt ?? ''}</td>
                      <td className="io">{s.outputs.map((o) => <code key={o} title={pattern.variables[`${s.id}.${o}`]}>→ {o}</code>)}{Object.values(s.inputs).filter(Boolean).map((v) => <code key={v} className="in">← {v}</code>)}</td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
        </>
      }
      right={
        <div className="detail">
          <header><b>{step.name}</b><span className={`st st-${step.status}`}>{STEP_TEXT[step.status]}</span></header>
          {step.status === 'RECONCILE' && (
            <Reconcile key={`${patternId}:${step.id}`} step={step} orderId={pattern.variables['order.orderId'] ?? ''} onDone={(v) => fire({ type: 'reconciledDone' }, v)} onRetry={() => fire({ type: 'reconciledNotExecuted' })} />
          )}
          {step.wait && step.status === 'WAITING' && (
            <fieldset><legend>待っている条件</legend>
              <p>{step.wait.reason}</p>
              <ul className="conds">{step.wait.conditions.map((c) => <li key={c.text} className={c.met ? 'met' : ''}>{c.met ? '✓ 成立' : '○ 未成立'}　{c.text}</li>)}</ul>
              <p className="muted">最終確認 {step.wait.checkedAt}　取得元 {step.wait.source}</p>
            </fieldset>
          )}
          {Object.keys(step.inputs).length > 0 && (
            <fieldset><legend className="tone-input">入力の割当</legend>
              {Object.entries(step.inputs).map(([field, value]) => (
                <label key={field} className="field"><span>{field}</span>
                  <select value={value} onChange={(e) => assign(field, e.target.value)}>
                    <option value="">ケースの値を使う</option>
                    {sources.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                  {value && <small className="muted">現在の値: {pattern.variables[value] ?? '未確定'}</small>}
                </label>
              ))}
            </fieldset>
          )}
          {step.outputs.length > 0 && <fieldset><legend className="tone-expected">後の工程へ渡す値</legend>{step.outputs.map((o) => <div key={o} className="kv"><span>{o}</span><b>{pattern.variables[`${step.id}.${o}`] ?? '未確定'}</b></div>)}</fieldset>}
        </div>
      }
      bottom={
        <div className="result"><div className="tabs"><button role="tab" aria-selected>引継ぎ変数</button></div>
          <div className="result-body"><table><thead><tr><th>変数</th><th>値</th><th>設定した工程</th></tr></thead>
            <tbody>{Object.entries(pattern.variables).map(([k, v]) => <tr key={k}><td>{k}</td><td>{v}</td><td>{pattern.steps.find((s) => s.id === k.split('.')[0])?.name}</td></tr>)}</tbody></table></div>
        </div>
      }
    /></Workspace>
  )
}

/** 結果不明の確定。後の工程が使う値は、業務画面で確かめた値を人が入れる */
function Reconcile({ step, orderId, onDone, onRetry }: { step: ScenarioStep; orderId: string; onDone: (outputs: Record<string, string>) => void; onRetry: () => void }): ReactNode {
  const [values, setValues] = useState<Record<string, string>>({})
  const ready = step.outputs.every((o) => values[o]?.trim())
  return (
    <div className="alert">
      <p>{step.reason}</p>
      <p>受注番号 <b>{orderId}</b> で出荷データの有無を確認してください。</p>
      {step.outputs.map((o) => (
        <label key={o} className="field"><span>登録済みの {o}</span>
          <input value={values[o] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [o]: e.target.value }))} />
        </label>
      ))}
      <button className="primary" disabled={!ready} onClick={() => onDone(Object.fromEntries(step.outputs.map((o) => [`${step.id}.${o}`, values[o]!.trim()])))}>登録済みだった（次へ進む）</button>
      <button onClick={onRetry}>未登録だった（実行し直す）</button>
      {!ready && <p>登録済みの場合は、後の工程で使う値を入力すると次へ進めます。</p>}
    </div>
  )
}
