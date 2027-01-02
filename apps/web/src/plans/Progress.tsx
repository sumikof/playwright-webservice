import { type Progress, percent, type Totals } from '@pws/shared'
import { type ReactNode, useCallback, useEffect } from 'react'
import { api } from '../api'
import { ErrorNote } from '../form'
import { Meter } from '../quality/Coverage'
import { useLoad } from '../useLoad'
import { Panes } from '../workspace/Workspace'

interface View {
  today: string; totals: Totals; days: Progress['days']; assignees: (Totals & { id: string | null; name: string })[]; specs: (Totals & { id: string; name: string; kind: string })[]
  scenarios: { specId: string; specName: string; days: { day: number; done: number; of: number }[]; steps: { key: string; name: string; day: number; done: number; open: number; of: number }[] }[]
}
const n = (v: number): string => v.toLocaleString()

/** 計画の進捗。件数は、何度実行しても1ケースを1件と数える */
export function PlanProgress({ base, tick, tabs, onPick }: { base: string; tick: number; /** 集計の行から、対象のケースを見る */ onPick?: (word: string) => void; /** ないときは、ペインに分けない */ tabs?: ReactNode }): ReactNode {
  const frame = (body: ReactNode): ReactNode => (tabs ? <Panes center={<>{tabs}{body}</>} /> : body)
  const { data, error, refresh } = useLoad(useCallback((signal: AbortSignal) => api<View>('GET', `${base}/progress`, { signal }), [base]))
  useEffect(() => { if (tick > 0) refresh() }, [tick, refresh])
  if (!data) return frame(error ? <ErrorNote error={error} /> : <p className="empty">集計しています…</p>)
  const { totals: t, days, assignees, specs, scenarios, today } = data
  const most = Math.max(1, ...days.map((d) => Math.max(d.planned, d.actual)))
  return frame(<div className="coverage">
    <div className="stats" role="group" aria-label="進捗の集計">
      <Meter label="実行" ratio={t.executed} title="合否の出たケース / 対象" />
      <Meter label="最新の成功" ratio={t.passed} title="最新の結果が合格 / 合否の出たケース。手動判定を反映します" />
      <Meter label="初回の成功" ratio={t.firstPassed} title="最初の結果が合格 / 初回に合否の出たケース。自動の判定だけで数え、手動判定では変わりません" />
      <div className="stat-note">
        <div>{([['合格', t.cases.pass], ['不合格・エラー', t.cases.fail], ['要確認', t.cases.review], ['未実行', t.cases.none], ['確かめない', t.cases.skip], ['実行中・待機中', t.running]] as const).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${n(v)}`).join('　') || '対象がありません'}</div>
        <div className="muted">試行 {n(t.attempts)}回{t.manual > 0 && `　手動判定 ${n(t.manual)}件`}</div>
      </div>
    </div>
    {(t.stale > 0 || t.late > 0 || t.unassigned > 0 || t.unplanned > 0) && <p className="note" role="region" aria-label="計画の注意">{t.stale > 0 && <b className="bad">版を固定し直した後に未実行 {n(t.stale)}件　</b>}{t.late > 0 && <b className="bad">予定を過ぎて未実行 {n(t.late)}件　</b>}{t.unassigned > 0 && <>担当なし {n(t.unassigned)}件　</>}{t.unplanned > 0 && <>予定日なし {n(t.unplanned)}件</>}</p>}
    <h3 className="pad">日別の予定と実績</h3>
    {days.length === 0 ? <p className="muted pad">「対象」でケースを選び、「担当・予定…」で予定日を決めると、ここに示します</p> : <table className="days" aria-label="日別の予定と実績">
      <thead><tr><th style={{ width: 130 }}>日付</th><th className="num" style={{ width: 70 }}>予定</th><th className="num" style={{ width: 70 }}>実績</th><th><i className="key planned" /> 予定　<i className="key" /> 実績</th><th className="num" style={{ width: 90 }}>予定の累計</th><th className="num" style={{ width: 90 }}>実績の累計</th></tr></thead>
      <tbody>{days.map((d) => <tr key={d.day} className={d.day === today ? 'on' : ''}><td>{d.day}{d.day === today && '（今日）'}</td><td className="num">{n(d.planned)}</td><td className="num">{n(d.actual)}</td>
        <td><i className="bar planned" style={{ width: `${(d.planned / most) * 100}%` }} /><i className="bar" style={{ width: `${(d.actual / most) * 100}%` }} /></td><td className="num">{n(d.plannedTotal)}</td><td className="num">{d.day > today ? '' : n(d.actualTotal)}</td></tr>)}</tbody>
    </table>}
    {days.length > 0 && <p className="muted pad">実績は、最初に判定が出た日に1回だけ数えます。やり直しても変わりません</p>}
    <h3 className="pad">担当別</h3><Breakdown name="担当別の進捗" rows={assignees.map((a) => ({ ...a, key: a.id ?? '', label: a.id === null ? <span className="bad">担当なし</span> : a.name, word: a.id === null ? undefined : a.name }))} {...{ onPick }} />
    <h3 className="pad">仕様別</h3><Breakdown name="仕様別の進捗" rows={specs.map((s) => ({ ...s, key: s.id, label: <a href={`#${s.kind}/${s.id}`}>{s.name}</a>, word: s.name }))} {...{ onPick }} />
    {scenarios.length > 0 && <><h3 className="pad">シナリオの営業日ごとの進み具合</h3><table aria-label="シナリオの営業日ごとの進み具合"><tbody>{scenarios.map((s) => <tr key={s.specId}><th scope="row">{s.specName}</th><td>{s.days.map((d) => `D${d.day}: ${n(d.done)} / ${n(d.of)}件`).join('　')}</td></tr>)}</tbody></table>
      <h3 className="pad">工程別</h3>{scenarios.map((s) => <table key={s.specId} className="breakdown" aria-label={`${s.specName}の工程別の進捗`}><thead><tr><th>{s.specName}</th>{['営業日', '済み', '途中・待機', '未開始'].map((h) => <th key={h} className="num">{h}</th>)}</tr></thead>
        <tbody>{s.steps.map((x) => <tr key={x.key}><td>{x.name}</td><td className="num">D{x.day}</td>{[x.done, x.open, x.of - x.done - x.open].map((v, i) => <td key={i} className="num">{n(v)}</td>)}</tr>)}</tbody></table>)}</>}
  </div>)
}

function Breakdown({ name, rows, onPick }: { name: string; onPick?: ((word: string) => void) | undefined; rows: (Totals & { key: string; label: ReactNode; /** 対象の表で探す言葉 */ word?: string | undefined })[] }): ReactNode {
  return <table className="breakdown" aria-label={name}>
    <thead><tr><th>{name.startsWith('担当') ? '担当' : '仕様'}</th>{['対象', '合格', '不合格・エラー', '要確認', '未実行', '予定を過ぎて未実行', '初回の成功', '最新の成功', '試行'].map((h) => <th key={h} className="num">{h}</th>)}{onPick && <th><span className="sr-only">操作</span></th>}</tr></thead>
    <tbody>{rows.map((r) => <tr key={r.key}><td>{r.label}</td>{[r.total, r.cases.pass, r.cases.fail, r.cases.review, r.cases.none].map((v, i) => <td key={i} className="num">{n(v)}</td>)}<td className={`num${r.late > 0 ? ' bad' : ''}`}>{n(r.late)}</td><td className="num">{percent(r.firstPassed)}</td><td className="num">{percent(r.passed)}</td><td className="num">{n(r.attempts)}</td>{onPick && <td>{r.word && <button aria-label={`${r.word}のケースを見る`} onClick={() => onPick(r.word!)}>ケースを見る</button>}</td>}</tr>)}</tbody>
  </table>
}
