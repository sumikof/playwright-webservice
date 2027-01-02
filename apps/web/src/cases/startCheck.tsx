import { type ReactNode, useRef, useState } from 'react'
import { ErrorNote } from '../form'
import { dayText } from '../format'

export interface Preset { label: string; day: string }
export interface Dates { businessDays: string[]; plannedDays: string[] }
export interface StartCheck<T> {
  check: T; text: string; setText: (v: string) => void
  /** 調べ終えた日付。表示と違う日付で始めないよう、開始のときはこれを送る */
  businessDate: string | undefined
  /** 環境の日付ではなく、人が選んだ日付か */ picked: boolean
  apply: (date?: string) => void; /** 調べている途中か、入力した日付をまだ反映していない */ pending: boolean; error: unknown
}

/** 開始日を変えながら、実行の前の検査をやり直す。後から始めた検査だけを使う */
export function useStartCheck<T extends { dates: Dates | null }>(load: (date?: string) => Promise<T>, initial: T): StartCheck<T> {
  const [state, setState] = useState<{ check: T; picked?: string | undefined }>({ check: initial })
  const [text, setText] = useState(initial.dates?.businessDays[0] ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const no = useRef(0)
  const run = async (date?: string): Promise<void> => {
    const mine = ++no.current
    setBusy(true)
    try {
      const check = await load(date)
      if (mine !== no.current) return
      setState({ check, picked: date })
      setText(date ?? check.dates?.businessDays[0] ?? '')
      setError(undefined)
    } catch (err) {
      if (mine === no.current) setError(err)
    } finally {
      if (mine === no.current) setBusy(false)
    }
  }
  const businessDate = state.picked ?? state.check.dates?.businessDays[0]
  return { check: state.check, text, setText, businessDate, picked: state.picked !== undefined, apply: (date) => void run(date), pending: busy || text !== (businessDate ?? ''), error }
}

/** 開始日（D0）の業務日付と、その後の予定 */
export function StartDate({ value: v }: { value: StartCheck<{ dates: Dates | null; presets: Preset[] }> }): ReactNode {
  const dates = v.check.dates
  const changed = v.text !== (v.businessDate ?? '')
  return (
    <section aria-label="日付の予定">
      <label>開始日（D0）の業務日付 <input type="date" value={v.text} onChange={(e) => v.setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && changed && v.text) { e.preventDefault(); v.apply(v.text) } }} /></label>{' '}
      {changed && <button type="button" disabled={!v.text} onClick={() => v.apply(v.text)}>日付を反映</button>}
      {v.picked ? <button type="button" onClick={() => v.apply()}>環境の業務日付に合わせる</button> : dates && !changed && <small className="muted">環境の現在の業務日付です</small>}
      {v.check.presets.length > 0 && <div className="line"><small className="muted">月末・年度末から選ぶ</small>{v.check.presets.map((p) => <button key={p.label} type="button" onClick={() => v.apply(p.day)}>{p.label}（{dayText(p.day)}）</button>)}</div>}
      <ErrorNote error={v.error} />
      {dates && <div className="scroll small"><table><thead><tr><th>営業日</th><th>業務日付</th><th>実施の予定</th></tr></thead><tbody>{dates.businessDays.map((d, i) => <tr key={d}><td>D{i}</td><td>{dayText(d)}</td><td>{dayText(dates.plannedDays[i]!)}</td></tr>)}</tbody></table></div>}
    </section>
  )
}
