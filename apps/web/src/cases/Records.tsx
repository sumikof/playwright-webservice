import type { Verdict } from '@pws/shared'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { Form } from '../form'
import type { TableActions } from '../table/TableEditor'
import { VerdictBadge } from '../Verdict'

export const CAUSE = { product_defect: '製品の不具合', case_defect: 'テストケースの誤り', automation_defect: '自動化の誤り', data_defect: 'テストデータの誤り', environment: '環境の問題', external_system: '外部システムの問題', investigating: '調査中' } as const
export type Cause = keyof typeof CAUSE
export interface Review { verdict: Verdict | null; comment: string; by: string; at: string }
export interface Failure { cause: Cause; ticketId: string | null; ticketUrl: string | null; comment: string; by: string; at: string }
export const causeText = ({ cause, ticketId }: { cause: Cause | null; ticketId: string | null }): string => (cause ? `${CAUSE[cause]}${ticketId ? `（${ticketId}）` : ''}` : '')
const when = (s: string): string => new Date(s).toLocaleString('ja-JP')

interface Target { projectId: string; attemptIds: string[]; onDone: (text: string) => void }
const count = (n: number): string => (n > 1 ? `${n.toLocaleString()}件に` : '')

function ReviewForm({ projectId, attemptIds, manual, onDone }: Target & { /** 取り消せる手動判定がある */ manual: boolean }): ReactNode {
  const [verdict, setVerdict] = useState<string>()
  return (
    <Form submit="判定を記録する" className="form line" onSubmit={async ({ comment = '' }) => {
      const { recorded } = await api<{ recorded: number }>('POST', `/projects/${projectId}/attempts/reviews`, { body: { attemptIds, verdict: verdict === 'none' ? null : verdict, comment } })
      onDone(verdict === 'none' ? `${recorded.toLocaleString()}件の手動判定を取り消しました` : `${count(recorded)}手動判定を記録しました`)
    }}>
      {(issue) => <>
        <div role="radiogroup" aria-label="手動判定">
          {([['PASS', 'PASS（合格とする）'], ['FAIL', 'FAIL（不合格とする）'], ['SKIP', 'SKIP（確かめない）'], ...(manual ? [['none', '手動判定を取り消す']] : [])] as [string, string][]).map(([v, label]) => (
            <label key={v} className="check"><input type="radio" name="verdict" required checked={verdict === v} onChange={() => setVerdict(v)} />{label}</label>
          ))}
        </div>
        <label>確認した内容と理由 <input name="comment" required maxLength={2000} aria-invalid={issue('comment') !== undefined} placeholder="画面で登録内容を確認した など" /></label>
      </>}
    </Form>
  )
}

function FailureForm({ projectId, attemptIds, now, onDone }: Target & { now?: Failure | undefined }): ReactNode {
  return (
    <Form submit="原因を記録する" className="form line" onSubmit={async ({ cause, ticketId, ticketUrl, comment = '' }) => {
      const { recorded } = await api<{ recorded: number }>('POST', `/projects/${projectId}/attempts/failure-notes`, { body: { attemptIds, cause, ticketId: ticketId?.trim() || null, ticketUrl: ticketUrl?.trim() || null, comment } })
      onDone(`${count(recorded)}失敗の原因を記録しました`)
    }}>
      {(issue) => <>
        <label>原因 <select name="cause" aria-label="原因" required defaultValue={now?.cause ?? ''}><option value="" disabled>選んでください</option>{Object.entries(CAUSE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label>障害票の番号 <input name="ticketId" maxLength={100} defaultValue={now?.ticketId ?? ''} placeholder="BUG-123" /></label>
        <label>障害票のURL <input name="ticketUrl" maxLength={2000} defaultValue={now?.ticketUrl ?? ''} aria-invalid={issue('ticketUrl') !== undefined} placeholder="https://" />{issue('ticketUrl') && <small className="bad">{issue('ticketUrl')}</small>}</label>
        <label>メモ <input name="comment" maxLength={2000} /></label>
      </>}
    </Form>
  )
}

/** 1つの試行の、手動判定と失敗の原因。記録は消さずに積み上げる */
export function Records({ projectId, attempt: a, canRecord, onChanged }: {
  projectId: string; canRecord: boolean; onChanged: () => void
  attempt: { id: string; verdict: Verdict; manualVerdict: Verdict | null; finishedAt: string | null; status: string; isLatest: boolean; reviews: Review[]; failures: Failure[] }
}): ReactNode {
  const open = canRecord && a.isLatest && a.finishedAt !== null && a.status !== 'CANCELLED'
  const target = { projectId, attemptIds: [a.id], onDone: onChanged }
  return (
    <div className="flow records">
      <section aria-label="手動判定の記録">
        <h3>手動判定</h3>
        <p className="note">自動 <VerdictBadge verdict={a.verdict} />{a.manualVerdict ? <>　手動 <VerdictBadge verdict={a.manualVerdict} />　<span className="muted">集計には手動の判定を使います。自動の判定も残ります</span></> : <span className="muted">　手動判定はありません</span>}</p>
        {open && <ReviewForm key={a.reviews.length} {...target} manual={a.manualVerdict !== null} />}
        {a.reviews.length > 0 && <table><thead><tr><th>判定</th><th>確認した内容と理由</th><th>確認者</th><th>日時</th></tr></thead>
          <tbody>{a.reviews.map((r) => <tr key={r.at}><td>{r.verdict ? <VerdictBadge verdict={r.verdict} /> : '取り消し'}</td><td>{r.comment}</td><td>{r.by}</td><td>{when(r.at)}</td></tr>)}</tbody></table>}
      </section>
      <section aria-label="失敗の原因の記録">
        <h3>失敗の原因と障害票</h3>
        {open && <FailureForm key={a.failures.length} {...target} now={a.failures[0]} />}
        {a.failures.length > 0 ? <table><thead><tr><th>原因</th><th>障害票</th><th>メモ</th><th>記録した人</th><th>日時</th></tr></thead>
          <tbody>{a.failures.map((f, i) => <tr key={f.at} className={i > 0 ? 'muted' : ''}><td>{CAUSE[f.cause]}</td><td>{f.ticketUrl ? <a href={f.ticketUrl} target="_blank" rel="noopener noreferrer">{f.ticketId ?? f.ticketUrl}</a> : f.ticketId}</td><td>{f.comment}</td><td>{f.by}</td><td>{when(f.at)}</td></tr>)}</tbody></table>
          : <p className="muted">記録はありません</p>}
      </section>
      {!open && canRecord && <p className="muted">{a.finishedAt === null ? '実行が終わると記録できます' : a.status === 'CANCELLED' ? '取り消した実行には記録できません' : '記録できるのは、最新の試行だけです'}</p>}
    </div>
  )
}

/** 表で選んだケースの最新の結果に、判定か原因をまとめて記録する */
export function RecordSelected({ projectId, attemptOf, actions: { targets, notify }, onDone }: { projectId: string; attemptOf: (rowId: string) => string | null | undefined; actions: TableActions; onDone: () => void }): ReactNode {
  const [chosen, setChosen] = useState<{ attemptIds: string[]; rows: number }>()
  return <>
    <button disabled={targets.size === 0} title="選んだケースの結果に、手動判定か失敗の原因を記録します" onClick={() => {
      const attemptIds = [...targets].flatMap((id) => attemptOf(id) ?? [])
      if (attemptIds.length === 0) notify({ text: '選んだケースは、まだ実行していません', tone: 'warn' })
      else setChosen({ attemptIds, rows: targets.size })
    }}>判定・原因…</button>
    {chosen && <RecordDialog {...{ projectId, ...chosen }} onClose={() => setChosen(undefined)} onDone={(text) => { setChosen(undefined); notify({ text, tone: 'info' }); onDone() }} />}
  </>
}
function RecordDialog({ rows, onClose, ...target }: Target & { rows: number; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  return (
    <dialog ref={ref} className="dialog wide records" aria-label="判定・原因の記録" onCancel={onClose}>
      <h2>{target.attemptIds.length.toLocaleString()}件の最新の結果に記録</h2>
      {rows > target.attemptIds.length && <p className="note">まだ実行していない{(rows - target.attemptIds.length).toLocaleString()}件は除いています</p>}
      <h3>手動判定</h3><p className="muted">自動の判定は残り、集計には手動の判定を使います</p><ReviewForm {...target} manual />
      <h3>失敗の原因と障害票</h3><FailureForm {...target} />
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}
