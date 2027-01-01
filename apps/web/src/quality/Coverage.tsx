import { CONDITION_STATE_TEXT, type ConditionState, type CoverageSummary, OUTCOME_TEXT, outcomeOf, percent, type Ratio, type Verdict } from '@pws/shared'
import { type ReactNode, useCallback, useState } from 'react'
import { api } from '../api'
import { METHOD_TEXT } from '../cases/methods'
import { ErrorNote } from '../form'
import { useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'
import { Panes } from '../workspace/Workspace'
import { loadSpecs } from './api'

interface Case { id: string; specId: string; code: string; name: string; latest: Verdict; stale: boolean; manual: boolean; outside: boolean }
interface ConditionRow { id: string; code: string; title: string; requirement: string | null; excluded: string | null; state: ConditionState; cases: number[] }
export interface CoverageData {
  summary: CoverageSummary; conditions: ConditionRow[]; cases: Case[]
  requirements: Ratio & { excluded: { code: string; title: string; reason: string }[]; missing: { id: string; code: string; title: string }[] }
  generations: { id: string; specId: string; method: keyof typeof METHOD_TEXT; createdAt: string; kept: Ratio; excluded: number; infeasible: number }[]
  flows: { specId: string; code: string; name: string; steps: Ratio; missing: string[] }[]
}

const TONE: Record<ConditionState, [mark: string, tone: string]> = { undesigned: ['○', 'PENDING'], failed: ['✕', 'FAIL'], review: ['?', 'REVIEW'], open: ['○', 'PENDING'], verified: ['✓', 'PASS'], excluded: ['–', 'SKIP'] }
const ORDER = ['pass', 'fail', 'review', 'stale', 'none', 'skip'] as const
const PAGE = 50

/** 件数のメーター。率だけでなく、分子と分母を必ず示す */
export function Meter({ label, ratio, title }: { label: string; ratio: Ratio; title: string }): ReactNode {
  return (
    <div className="stat" title={title}>
      <span>{label}</span><b>{percent(ratio)}</b>
      <i className="meter" aria-hidden><i style={{ width: ratio.of === 0 ? 0 : `${(ratio.n / ratio.of) * 100}%` }} /></i>
      <small>{ratio.n.toLocaleString()} / {ratio.of.toLocaleString()}件</small>
    </div>
  )
}

/** S14 網羅性。全体、1つの仕様、または1つの計画について、確かめていないところを見つける */
export function Coverage({ projectId, specId, planId, tabs }: { projectId: string; specId?: string; planId?: string; tabs?: ReactNode }): ReactNode {
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [view, specs] = await Promise.all([api<CoverageData>('GET', `/projects/${projectId}/coverage?${specId ? `specId=${specId}` : planId ? `planId=${planId}` : ''}`, { signal }), loadSpecs(projectId, signal)])
    return { view, specs: new Map(specs.map((s) => [s.id, s])), at: new Date() }
  }, [projectId, specId, planId]))
  const [filter, setFilter] = useState<ConditionState>()
  const [matrix, setMatrix] = useState(false)
  const [activeId, setActiveId] = useState<string>()
  if (!data) return <Panes center={<>{tabs}{error ? <ErrorNote error={error} /> : <p className="empty">集計しています…</p>}</>} />
  const { view: { summary: s, conditions, cases, requirements, generations, flows }, specs, at } = data
  const shown = conditions.filter((c) => !filter || c.state === filter)
  const active = conditions.find((c) => c.id === activeId)
  const specLink = (id: string): ReactNode => { const x = specs.get(id); return x && <a href={`#${x.kind}/${id}`}>{x.code} {x.name}</a> }
  const whole = !specId && !planId
  return <Panes
    center={<>{tabs}<div className="coverage">
      <div className="stats" role="group" aria-label="網羅性の集計">
        {whole && <Meter label="要求" ratio={requirements} title="観点のある要求 / 対象の要求" />}
        <Meter label="設計" ratio={s.designed} title="ケースのある観点 / 対象の観点" />
        <Meter label="実行" ratio={s.executed} title="合否の出たケース / 対象のケース" />
        <Meter label="成功" ratio={s.passed} title="合格したケース / 合否の出たケース" />
        <Meter label="検証済み" ratio={s.verified} title="結び付けたケースがすべて合格した観点 / 対象の観点" />
        <div className="stat-note">
          <div>ケース: {ORDER.filter((k) => s.cases[k] > 0).map((k) => `${OUTCOME_TEXT[k]} ${s.cases[k].toLocaleString()}`).join('　') || 'なし'}{s.manual > 0 && <>　<span className="muted">うち手動判定 {s.manual.toLocaleString()}</span></>}</div>
          <div className="muted">1ケースは、何度実行しても1件と数えます。{at.toLocaleTimeString('ja-JP')} 時点 <button onClick={reload}>更新</button></div>
        </div>
      </div>
      {conditions.length === 0 ? <p className="empty">対象の観点がありません。<a href="#asset/quality">共通資産の「要求・観点」</a>で観点を加え、ケースと結び付けると、ここに示します</p> : <>
        <div className="line" role="group" aria-label="状態で絞り込む">
          <button aria-pressed={!filter} onClick={() => setFilter(undefined)}>すべて {conditions.length.toLocaleString()}</button>
          {(Object.keys(CONDITION_STATE_TEXT) as ConditionState[]).filter((k) => s.conditions[k] > 0).map((k) => <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>{CONDITION_STATE_TEXT[k]} {s.conditions[k].toLocaleString()}</button>)}
          <label className="check"><input type="checkbox" checked={matrix} onChange={(e) => setMatrix(e.target.checked)} />ケースごとの表で見る</label>
        </div>
        {matrix ? <Matrix key={filter} {...{ cases, activeId }} conditions={shown} onPick={setActiveId} /> : <div className="flow"><table aria-label="観点ごとの状態">
          <thead><tr><th style={{ width: 110 }}>状態</th><th style={{ width: 110 }}>観点</th><th>内容</th><th style={{ width: 110 }}>要求</th><th style={{ width: 60 }}>ケース</th><th>結果の内訳・対象外の理由</th></tr></thead>
          <tbody>{shown.map((c) => <tr key={c.id} className={c.id === activeId ? 'on' : ''} onClick={() => setActiveId(c.id)}><td><StateBadge state={c.state} /></td><td><button className="link" onClick={() => setActiveId(c.id)}>{c.code}</button></td><td>{c.title}</td><td>{c.requirement}</td><td>{c.cases.length.toLocaleString()}</td><td>{c.excluded ?? breakdown(c.cases.map((i) => cases[i]!))}</td></tr>)}</tbody>
        </table></div>}
      </>}
      {whole && requirements.missing.length > 0 && <Fold title={`観点のない要求 ${requirements.missing.length.toLocaleString()}件`}>{requirements.missing.map((r) => <li key={r.id}>{r.code} {r.title}</li>)}</Fold>}
      {whole && requirements.excluded.length > 0 && <Fold title={`対象外の要求 ${requirements.excluded.length.toLocaleString()}件`}>{requirements.excluded.map((r) => <li key={r.code}>{r.code} {r.title}<span className="muted">（{r.reason}）</span></li>)}</Fold>}
      {flows.length > 0 && <Fold title="業務フロー（最新の実行が通った工程）" open>{flows.map((f) => <li key={f.specId}>{specLink(f.specId)}　{percent(f.steps)}（{f.steps.n} / {f.steps.of}工程）{f.missing.length > 0 && <span className="muted">　まだ通っていない工程: {f.missing.join('、')}</span>}</li>)}</Fold>}
      {generations.length > 0 && <Fold title="生成した組合せ（作った件数のうち、いまあるケース）" open>{generations.map((g) => <li key={g.id}>{specLink(g.specId)}　{METHOD_TEXT[g.method]}　{percent(g.kept)}（{g.kept.n.toLocaleString()} / {g.kept.of.toLocaleString()}件）{(g.excluded > 0 || g.infeasible > 0) && <span className="muted">　条件で除いた組合せ {g.excluded.toLocaleString()}件{g.infeasible > 0 && `、そのために満たせない組 ${g.infeasible.toLocaleString()}件`}</span>}</li>)}</Fold>}
    </div></>}
    bottom={active ? <section className="result" aria-label="観点のケース"><div className="result-body">
      <p className="note"><StateBadge state={active.state} /> <b>{active.code}</b> {active.title}{active.excluded && <span className="muted">（対象外: {active.excluded}）</span>}</p>
      {active.cases.length === 0 ? <p className="empty">まだケースがありません。ケースの表でケースを選び、「観点…」で結び付けます</p> : <table><thead><tr><th>最新結果</th><th>ケース</th><th>名称</th><th>テスト仕様</th></tr></thead>
        <tbody>{active.cases.map((i) => cases[i]!).map((c) => <tr key={c.id}><td><Latest of={c} /></td><td>{c.code || '（ID未設定）'}</td><td>{c.name}</td><td>{specLink(c.specId)}</td></tr>)}</tbody></table>}
    </div></section> : <p className="empty">観点を選ぶと、結び付いたケースを示します</p>}
  />
}

const StateBadge = ({ state }: { state: ConditionState }): ReactNode => <span className={`v v-${TONE[state][1]}`}><i aria-hidden>{TONE[state][0]}</i>{CONDITION_STATE_TEXT[state]}</span>
const Latest = ({ of: c }: { of: Case }): ReactNode => (c.outside ? <span className="muted">計画外</span> : <VerdictBadge verdict={c.latest} manual={c.manual} stale={c.stale} />)
const breakdown = (cases: readonly Case[]): string => {
  const by = Map.groupBy(cases.filter((c) => !c.outside), outcomeOf)
  const outside = cases.filter((c) => c.outside).length
  return [...ORDER.filter((k) => by.has(k)).map((k) => `${OUTCOME_TEXT[k]} ${by.get(k)!.length.toLocaleString()}`), ...(outside > 0 ? [`計画に含まれない ${outside.toLocaleString()}`] : [])].join('　')
}
const Fold = ({ title, open = false, children }: { title: string; open?: boolean; children: ReactNode }): ReactNode => <details open={open} className="pad"><summary>{title}</summary><ul className="plain">{children}</ul></details>

/** 観点×ケースの表。ケースが多いときは、50件ずつ示す */
function Matrix({ conditions, cases, activeId, onPick }: { conditions: ConditionRow[]; cases: Case[]; activeId: string | undefined; onPick: (id: string) => void }): ReactNode {
  const [page, setPage] = useState(0)
  const used = [...new Set(conditions.flatMap((c) => c.cases))].sort((a, b) => a - b)
  const columns = used.slice(page * PAGE, (page + 1) * PAGE)
  return <div className="flow">
    {used.length > PAGE && <div className="line pad"><button disabled={page === 0} onClick={() => setPage(page - 1)}>前の{PAGE}件</button><span>ケース {(page * PAGE + 1).toLocaleString()}–{Math.min(used.length, (page + 1) * PAGE).toLocaleString()} / {used.length.toLocaleString()}件</span><button disabled={(page + 1) * PAGE >= used.length} onClick={() => setPage(page + 1)}>次の{PAGE}件</button></div>}
    <table className="matrix" aria-label="観点とケースの表">
      <thead><tr><th>観点</th>{columns.map((i) => <th key={i} title={cases[i]!.name}><span>{cases[i]!.code || '（ID未設定）'}</span></th>)}</tr></thead>
      <tbody>{conditions.map((c) => { const own = new Set(c.cases); return <tr key={c.id} className={c.id === activeId ? 'on' : ''} onClick={() => onPick(c.id)}>
        <th scope="row"><StateBadge state={c.state} /> {c.code} {c.title}</th>{columns.map((i) => <td key={i}>{own.has(i) && <Latest of={cases[i]!} />}</td>)}
      </tr> })}</tbody>
    </table>
  </div>
}
