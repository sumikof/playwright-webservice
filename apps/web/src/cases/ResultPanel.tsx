import type { ReactNode } from 'react'
import { VerdictBadge } from '../Verdict'
import type { TableColumn } from '../table/TableEditor'
import type { CaseState } from './api'
import { type CaseRow, isStale } from './CaseWorkspace'
import { History } from './History'

export function ResultPanel({ projectId, row, columns }: { projectId: string; row: CaseRow; columns: readonly TableColumn<Omit<CaseState, 'id'>>[] }): ReactNode {
  return (
    <div className="result">
      <div className="tabs" role="tablist" aria-label="結果の内容">
        <button role="tab" aria-selected>変更履歴</button>
        <span className="push"><VerdictBadge verdict={row.state.latest} running={row.state.running} stale={isStale(row)} /></span>
      </div>
      <div className="result-body">
        {row.saved ? <History path={`/projects/${projectId}/cases/${row.id}/history`} titles={new Map(columns.map((c) => [c.key, c.title]))} reloadKey={row.saved} /> : <p className="empty">まだ保存していないケースです</p>}
      </div>
    </div>
  )
}
