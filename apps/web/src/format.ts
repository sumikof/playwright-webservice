const WEEK = ['日', '月', '火', '水', '木', '金', '土']
/** 2026-10-01 → 2026-10-01（木） */
export const dayText = (d: string): string => `${d}（${WEEK[new Date(`${d}T00:00:00Z`).getUTCDay()]}）`
/** 日だけが決まっている予定は 10/1、時刻もあれば 10/1 09:05 */
export const planText = (s: string | null): string => (s && new Date(s).getHours() === 0 && new Date(s).getMinutes() === 0 ? new Date(s).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) : shortTime(s))
/** 10/1 09:05 */
export const shortTime = (s: string | null): string => (s ? new Date(s).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '')
