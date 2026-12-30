import type { Verdict } from '@pws/shared'
import type { ReactNode } from 'react'

const MARK: Record<Verdict, string> = { PASS: '✓', FAIL: '✕', ERROR: '!', SKIP: '–', PENDING: '○', REVIEW: '?' }

export const VERDICT_TEXT = (v: Verdict): string => (v === 'PENDING' ? '未実行' : v)

/** 判定は色だけでなく記号と文字でも区別する */
export function VerdictBadge({ verdict, running = false, stale = false }: { verdict: Verdict; running?: boolean; stale?: boolean }): ReactNode {
  if (running) return <span className="v v-running"><i>▸</i>実行中</span>
  return <span className={`v v-${verdict}${stale ? ' v-stale' : ''}`} title={stale ? '編集前の内容に対する結果です' : undefined}><i aria-hidden>{MARK[verdict]}</i>{VERDICT_TEXT(verdict)}{stale && <small>編集前</small>}</span>
}
