import { hasRole, type ProjectRole } from '@pws/shared'
import { type ReactNode, useState } from 'react'
import { api } from '../api'
import { type Attempt, buildLines, ErrorBox, ReconcileBox, show, type Step, STATUS, time } from '../cases/ResultPanel'
import { Form } from '../form'
import { dayText } from '../format'
import { VerdictBadge } from '../Verdict'

type Wait = Step['waits'][number]
/** 待つ条件を、値の入った文にする */
export const waitText = (w: Wait): string => {
  switch (w.kind) {
    case 'datetime': return `${time(w.config.at!)} を過ぎる`
    case 'business_date': return `環境の業務日付が ${dayText(w.config.date!)} になる`
    case 'batch': return `${w.config.date} 分のバッチ「${w.config.key}」が正常に終わる`
    case 'signal': return `通知「${w.config.key}」が届く`
    case 'manual': return w.config.label ?? ''
    default: return 'DB照会の結果が条件を満たす'
  }
}
export const overdue = (s: Step): boolean => s.status === 'WAITING' && s.deadlineAt !== null && Date.parse(s.deadlineAt) < Date.now()
export const datePassed = (s: Step): boolean => s.status === 'READY' && !!s.expectedBusinessDate && !!s.observedBusinessDate && s.observedBusinessDate > s.expectedBusinessDate

/** 1つの工程の状態と、人の操作 */
export function StepDetail({ projectId, attempt, step, role, onChanged }: { projectId: string; attempt: Attempt; step: Step; role: ProjectRole; onChanged: () => void }): ReactNode {
  const enabled = hasRole(role, 'executor') && attempt.isLatest && attempt.finishedAt === null && attempt.intent !== 'CANCEL'
  const act = { projectId, step, onChanged }
  const output = (step.output ?? {}) as Record<string, unknown>
  return (
    <div className="detail">
      <header><b>{step.name}</b><span className={`st st-${step.status}`}>{STATUS[step.status]}</span></header>
      {step.status === 'RECONCILE' && <ReconcileBox {...act} enabled={enabled} />}
      {step.error && <ErrorBox {...act} restored={attempt.restored} enabled={hasRole(role, 'executor') && attempt.isLatest && attempt.status === 'ERROR'} />}
      {overdue(step) && <p className="alert">期限（{time(step.deadlineAt)}）を過ぎています。条件が成り立てば、続きから進みます</p>}
      {datePassed(step) && <AcceptDate {...act} enabled={enabled} />}
      {step.reason && step.status !== 'RECONCILE' && step.waits.length === 0 && !datePassed(step) && <p className="note">{step.reason}</p>}
      {step.waits.length > 0 && (
        <fieldset><legend>待つ条件</legend>
          <ul className="conds">{step.waits.map((w) => (
            <li key={w.id} className={w.satisfiedAt ? 'met' : ''}>
              {w.satisfiedAt ? '✓ 成立' : '○ 未成立'}　{waitText(w)}
              {w.evidence && <small>{w.evidence.message}{w.evidence.comment && `: ${w.evidence.comment}`}</small>}
              <small>{w.satisfiedAt ? `${time(w.satisfiedAt)}${w.satisfiedBy ? `　${w.satisfiedBy}` : ''}` : w.lastEvaluatedAt ? `最終確認 ${time(w.lastEvaluatedAt)}` : w.kind === 'manual' ? '人の確認を待っています' : 'まだ調べていません'}</small>
              {w.kind === 'manual' && !w.satisfiedAt && step.status === 'WAITING' && enabled && <ConfirmWait key={w.id} {...act} wait={w} />}
            </li>
          ))}</ul>
          {step.deadlineAt && !overdue(step) && <p className="muted">期限 {time(step.deadlineAt)}</p>}
        </fieldset>
      )}
      <fieldset><legend>予定と実績</legend>
        {attempt.businessDays && <div className="kv"><span>業務日付</span><b>{dayText(step.observedBusinessDate ?? step.expectedBusinessDate ?? attempt.businessDays[step.day] ?? '')}</b></div>}
        {attempt.plannedDays?.[step.day] && <div className="kv"><span>実施の予定</span><b>{dayText(attempt.plannedDays[step.day]!)}</b></div>}
        <div className="kv"><span>開始</span><b>{time(step.startedAt)}</b></div><div className="kv"><span>終了</span><b>{time(step.finishedAt)}</b></div>
        {buildLines(step.builds).map(([k, v]) => <div key={k} className="kv"><span>{k}の版</span><b>{v}</b></div>)}
      </fieldset>
      {Object.keys((step.input ?? {}) as object).length > 0 && <fieldset><legend className="tone-input">送った値</legend>{Object.entries(step.input as object).map(([k, v]) => <div key={k} className="kv"><span>{k}</span><b>{show(v)}</b></div>)}</fieldset>}
      {Object.keys(output).length > 0 && <fieldset><legend className="tone-expected">後の工程へ渡せる値</legend>{Object.entries(output).map(([k, v]) => <div key={k} className="kv"><span>{k}</span><b>{show(v)}</b></div>)}</fieldset>}
      {step.assertions.length > 0 && <fieldset><legend>検証</legend>{step.assertions.map((a, i) => <div key={i} className="kv"><span>{a.name}</span><VerdictBadge verdict={a.verdict} /></div>)}</fieldset>}
    </div>
  )
}

function ConfirmWait({ projectId, step, wait, onChanged }: { projectId: string; step: Step; wait: Wait; onChanged: () => void }): ReactNode {
  const [result, setResult] = useState<'ok' | 'ng'>()
  return (
    <Form submit="確認を確定する" className="confirm" onSubmit={async ({ comment = '' }) => {
      await api('POST', `/projects/${projectId}/wait-conditions/${wait.id}/confirm`, { body: { result, comment } })
      onChanged()
    }}>
      {(issue) => <>
        <div role="radiogroup" aria-label="確認の結果">
          <label className="check"><input type="radio" name="kind" required checked={result === 'ok'} onChange={() => setResult('ok')} />問題ない</label>
          <label className="check"><input type="radio" name="kind" required checked={result === 'ng'} onChange={() => setResult('ng')} />問題がある（{step.kind === 'manual' ? '不合格にする' : 'エラーで終える'}）</label>
        </div>
        <label>確認した内容{(step.requireComment || result === 'ng') && <em>*</em>}<textarea name="comment" rows={2} aria-label="確認した内容" aria-invalid={issue('comment') !== undefined} required={step.requireComment || result === 'ng'} /></label>
      </>}
    </Form>
  )
}

/** 業務日付が予定より先へ進んだ。日付の違う登録になるため、人が決めるまで送らない */
function AcceptDate({ projectId, step, enabled, onChanged }: { projectId: string; step: Step; enabled: boolean; onChanged: () => void }): ReactNode {
  return (
    <div className="errbox review">
      <b>業務日付が、予定より先へ進んでいます</b>
      <p>予定は {dayText(step.expectedBusinessDate!)}、環境は {dayText(step.observedBusinessDate!)} です。業務日付の違う登録になるため、送っていません。環境の業務日付を戻すと、自動で続きます。</p>
      {enabled && (
        <Form submit={`${step.observedBusinessDate} のまま続ける`} onSubmit={async ({ comment }) => { await api('POST', `/projects/${projectId}/step-executions/${step.id}/accept-date`, { body: { comment } }); onChanged() }}>
          {() => <label>続ける理由 <input name="comment" required /></label>}
        </Form>
      )}
    </div>
  )
}
