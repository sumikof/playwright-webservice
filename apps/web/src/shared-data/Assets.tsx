import type { ProjectRole } from '@pws/shared'
import { type ReactNode, useState } from 'react'
import { CaseWorkspace } from '../cases/CaseWorkspace'
import { canLeave } from '../leave'
import { Quality } from '../quality/Quality'
import { SharedData } from './SharedData'

/** S50 共通資産。IDを指定して開くのは共通手順と、要求・観点（quality）だけ */
export function Assets({ id, onSelect, ...common }: { projectId: string; role: ProjectRole; rowHeight: number; id: string | undefined; onSelect: (id: string | undefined, replace?: boolean) => void }): ReactNode {
  const [kind, setKind] = useState<'data' | 'procedure' | 'quality'>('data')
  const shown = id === 'quality' ? 'quality' : id ? 'procedure' : kind
  const go = (next: typeof kind): void => { if (next !== shown && canLeave()) { setKind(next); onSelect(next === 'quality' ? 'quality' : undefined, true) } }
  const head = (
    <div className="tabs" role="tablist" aria-label="共通資産の種類">
      <button role="tab" aria-selected={shown === 'data'} onClick={() => go('data')}>共通データ</button><button role="tab" aria-selected={shown === 'procedure'} onClick={() => go('procedure')}>共通手順</button><button role="tab" aria-selected={shown === 'quality'} onClick={() => go('quality')}>要求・観点</button>
    </div>
  )
  if (shown === 'quality') return <Quality {...common} head={head} />
  return shown === 'data' ? <SharedData {...common} head={head} /> : <CaseWorkspace {...common} kind="procedure" specId={id} onSelect={onSelect} head={head} />
}
