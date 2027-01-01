import type { AttemptStatus, Verdict } from '@pws/shared'
import type { ReactNode } from 'react'

const MARK: Record<Verdict, string> = { PASS: '✓', FAIL: '✕', ERROR: '!', SKIP: '–', PENDING: '○', REVIEW: '?' }

export const VERDICT_TEXT = (v: Verdict): string => (v === 'PENDING' ? '未実行' : v)

/** 判定は色だけでなく記号と文字でも区別する */
/** 終わっていない試行と、取り消した試行の表示。それ以外は判定を出す */
const PROGRESS: Partial<Record<AttemptStatus, [mark: string, text: string, tone: string]>> = {
  READY: ['…', '順番待ち', 'running'], WAITING: ['…', '待機中', 'REVIEW'], PAUSING: ['‖', '中断中', 'SKIP'], PAUSED: ['‖', '中断中', 'SKIP'], RUNNING: ['▸', '実行中', 'running'], RECONCILE: ['?', '結果確認', 'REVIEW'], CANCELLING: ['▪', '取消中', 'running'], CANCELLED: ['▪', '取消', 'SKIP'],
}

export function VerdictBadge({ verdict, status = null, stale = false, environment, manual = false }: { /** 手動判定による結果 */ manual?: boolean; verdict: Verdict; status?: AttemptStatus | null; stale?: boolean; environment?: string | null }): ReactNode {
  const title = [environment && `環境: ${environment}`, stale && '編集前の内容に対する結果です', manual && '手動で判定した結果です'].filter(Boolean).join('。') || undefined
  const progress = status && PROGRESS[status]
  if (progress && !(status === 'CANCELLED' && verdict !== 'PENDING')) return <span className={`v v-${progress[2]}`} title={title}><i aria-hidden>{progress[0]}</i>{progress[1]}</span>
  return <span className={`v v-${verdict}${stale ? ' v-stale' : ''}`} title={title}><i aria-hidden>{MARK[verdict]}</i>{VERDICT_TEXT(verdict)}{manual && <small>手動</small>}{stale && <small>編集前</small>}</span>
}
