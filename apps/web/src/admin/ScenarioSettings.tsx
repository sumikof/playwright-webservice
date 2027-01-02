import { type Binding, hasRole, type ProjectRole } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { BindingField, type Source } from '../cases/BindingField'
import { columnType, inputsOf, type Operation, outputsOf, useContracts } from '../cases/contracts'
import { ErrorNote, Field, Form } from '../form'
import { dayText } from '../format'
import { useLoad } from '../useLoad'

interface Environment { id: string; name: string; calendarId: string | null; version: number }
interface Calendar { id: string; name: string; closedWeekdays: number[]; exceptions: { day: string; isBusinessDay: boolean; note: string }[]; version: number }
type Kind = 'business_date' | 'batch'
interface StateSource { kind: Kind; key: string; operationId: string | null; inputs: Record<string, Binding>; valuePath: string; successValue: string; version: number }
interface Observation { kind: Kind; key: string; value: { date: string; status?: string; done?: boolean } | null; error: string | null; source: string; observedAt: string; recordedBy: string | null; outdated: boolean }
interface Signal { id: string; key: string; dedupeKey: string; payload: unknown; receivedAt: string }

const WEEK = ['日', '月', '火', '水', '木', '金', '土']
const time = (v: string): string => new Date(v).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' })
const METHOD = { query: 'DB照会', scenario: '画面操作' }
const HOW: Record<string, string> = { manual: '手動登録', notification: '通知', query: 'DB照会', api: 'API', screen: '画面操作' }

/** 業務シナリオで使う、営業日カレンダーと環境の状態 */
export function ScenarioSettings({ projectId, role }: { projectId: string; role: ProjectRole }): ReactNode {
  const base = `/projects/${projectId}`
  const admin = hasRole(role, 'admin')
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [environments, calendars, operations] = await Promise.all([api<{ items: Environment[] }>('GET', `${base}/environments`, { signal }), api<{ items: Calendar[] }>('GET', `${base}/calendars`, { signal }), api<{ items: Operation[] }>('GET', `${base}/operations`, { signal })])
    return { environments: environments.items, calendars: calendars.items, operations: operations.items }
  }, [base]))
  const [chosen, setChosen] = useState<string>()
  if (!data) return error ? <ErrorNote error={error} /> : null
  const env = data.environments.find((e) => e.id === chosen) ?? data.environments[0]
  return <>
    {env && (
      <section aria-label="業務日付とバッチ">
        <h2>業務日付とバッチ</h2>
        <p className="muted">業務シナリオは、環境の業務日付とバッチの終了を確かめてから次の工程へ進みます。対象システムのDBへは直接つながず、playwright-api に登録した照会か画面操作で調べるか、手動登録・通知で知ります。</p>
        <div className="line"><label>環境 <select aria-label="状態を表示する環境" value={env.id} onChange={(e) => setChosen(e.target.value)}>{data.environments.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label></div>
        <EnvironmentState key={env.id} {...{ projectId, env, role }} calendars={data.calendars} operations={data.operations} onChanged={reload} />
      </section>
    )}
    <Calendars base={base} calendars={data.calendars} admin={admin} onChanged={reload} />
  </>
}

function EnvironmentState({ projectId, env, calendars, operations, role, onChanged }: { projectId: string; env: Environment; calendars: Calendar[]; operations: Operation[]; role: ProjectRole; onChanged: () => void }): ReactNode {
  const path = `/projects/${projectId}/environments/${env.id}`
  const admin = hasRole(role, 'admin')
  const canRun = hasRole(role, 'executor')
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [state, signals] = await Promise.all([api<{ sources: StateSource[]; observations: Observation[] }>('GET', `${path}/state`, { signal }), api<{ items: Signal[] }>('GET', `${path}/signals`, { signal })])
    return { ...state, signals: signals.items }
  }, [path]))
  const [editing, setEditing] = useState<StateSource>()
  const [failure, setFailure] = useState<unknown>()
  const act = (work: () => Promise<unknown>): void => { setFailure(undefined); work().then(reload, setFailure) }
  const [checking, setChecking] = useState<{ name: string; reason?: string | undefined }>()
  /** 確認するたびに増やす。画面を離れるか、やめると、続きを確かめない */
  const turn = useRef(0)
  useEffect(() => () => { turn.current++ }, [])
  /** 画面操作は時間がかかるため、結果が出るまで続けて確かめる */
  const check = async (s: StateSource, name: string, date: string | undefined): Promise<void> => {
    const mine = ++turn.current
    setChecking({ name })
    try {
      while (turn.current === mine) {
        const r = await api<{ state: string; reason?: string }>('POST', `${path}/state/refresh`, { body: { kind: s.kind, key: s.key, ...(s.kind === 'batch' && { date }) } })
        if (r.state !== 'pending' || turn.current !== mine) return
        setChecking({ name, reason: r.reason })
        await new Promise((ok) => setTimeout(ok, 2000))
      }
    } finally {
      if (turn.current === mine) setChecking(undefined)
    }
  }
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  const business: StateSource = data.sources.find((s) => s.kind === 'business_date') ?? { kind: 'business_date', key: '', operationId: null, inputs: {}, valuePath: '', successValue: '', version: 0 }
  const rows = [business, ...data.sources.filter((s) => s.kind === 'batch')]
  const latest = (s: StateSource): Observation | undefined => data.observations.find((o) => o.kind === s.kind && o.key === s.key)
  const day = latest(business)
  const now = day?.outdated ? undefined : day?.value?.date
  const manual = rows.filter((s) => !s.operationId)
  return <>
    <ErrorNote error={failure ?? error} />
    <div className="line">
      <label>営業日カレンダー <select aria-label="営業日カレンダー" disabled={!admin} value={env.calendarId ?? ''} onChange={(e) => { setFailure(undefined); api('PATCH', path, { version: env.version, body: { calendarId: e.target.value || null } }).then(onChanged, setFailure) }}><option value="">使わない（毎日を営業日とする）</option>{calendars.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
    </div>
    <table className="list" aria-label="環境の状態">
      <thead><tr><th>対象</th><th>知る方法</th><th>最新の状態</th><th>確認した日時</th><th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>{rows.map((s) => {
        const o = latest(s)
        const name = s.kind === 'batch' ? s.key : '業務日付'
        return (
          <tr key={`${s.kind}/${s.key}`}>
            <td>{s.kind === 'batch' ? <>バッチ <code>{s.key}</code></> : '業務日付'}</td>
            <td>{s.operationId ? ((op) => <>{op ? METHOD[op.kind] : '操作'} <small className="muted">{op ? op.summary || op.externalId : '（使えない操作）'}</small></>)(operations.find((q) => q.id === s.operationId)) : '手動登録・通知'}</td>
            <td>{o?.outdated ? <span className="muted">まだありません（設定や接続先を変える前の値: {o.value?.date ?? '取得できません'}）</span> : !o ? <span className="muted">まだありません</span> : o.error ? <span className="bad">取得できません: {o.error}</span> : o.value && (s.kind === 'batch' ? <span className={o.value.done ? 'good' : ''}>{o.value.date} 分: {o.value.done ? '正常終了' : '終わっていない'}{o.value.status && `（${o.value.status}）`}</span> : <b>{dayText(o.value.date)}</b>)}</td>
            <td>{o && <>{time(o.observedAt)} <small className="muted">{HOW[o.source]}{o.recordedBy && ` ${o.recordedBy}`}</small></>}</td>
            <td className="actions">
              {s.operationId && canRun && <button aria-label={`${name}を今すぐ確認`} disabled={!!checking || (s.kind === 'batch' && !now)} title={s.kind === 'batch' ? '現在の業務日付の分を調べます' : undefined} onClick={() => act(() => check(s, name, now))}>{checking?.name === name ? '確認中…' : '今すぐ確認'}</button>}
              {admin && <button aria-label={`${name}の知る方法を設定`} onClick={() => setEditing(s)}>設定</button>}
              {admin && s.kind === 'batch' && <button aria-label={`${name}を削除`} onClick={() => confirm(`バッチ「${s.key}」を削除しますか？ 待っているシナリオは進まなくなります`) && act(() => api('DELETE', `${path}/state/source?kind=batch&key=${encodeURIComponent(s.key)}`, { version: s.version }))}>削除</button>}
            </td>
          </tr>
        )
      })}</tbody>
    </table>
    {checking?.reason && <p role="status" className="line">{checking.reason} <button onClick={() => { turn.current++; setChecking(undefined) }}>待つのをやめる</button></p>}
    {admin && !editing && <button onClick={() => setEditing({ kind: 'batch', key: '', operationId: null, inputs: {}, valuePath: '', successValue: '', version: 0 })}>＋ バッチ</button>}
    {editing && <SourceForm key={`${editing.kind}/${editing.key}`} {...{ projectId, path, operations }} source={editing} onClose={() => setEditing(undefined)} onDone={() => { setEditing(undefined); reload() }} />}
    {canRun && manual.length > 0 && <>
      <h3>状態の登録</h3>
      <Form className="form line" submit="登録する" onSubmit={async (v, form) => {
        const s = manual[Number(v.target)]!
        await api('POST', `${path}/state`, { body: { kind: s.kind, key: s.key, date: v.date, note: v.note, ...(s.kind === 'batch' && { done: v.done === 'on' }) } })
        form.reset()
        reload()
      }}>
        {(issue) => <>
          <Field label="登録する対象">{(p) => <select {...p} name="target">{manual.map((s, i) => <option key={i} value={i}>{s.kind === 'batch' ? `バッチ ${s.key}` : '業務日付'}</option>)}</select>}</Field>
          <Field label="登録する業務日付" issue={issue('date')}>{(p) => <input {...p} name="date" type="date" required />}</Field>
          <label className="check"><input type="checkbox" name="done" defaultChecked />正常に終わった（バッチのとき）</label>
          <Field label="メモ">{(p) => <input {...p} name="note" />}</Field>
        </>}
      </Form>
    </>}
    {data.signals.length > 0 && <details><summary>最近の通知（{data.signals.length}件）</summary>
      <table className="list"><thead><tr><th>受信</th><th>キー</th><th>内容</th></tr></thead><tbody>{data.signals.slice(0, 50).map((s) => <tr key={s.id}><td>{time(s.receivedAt)}</td><td><code>{s.key}</code></td><td>{JSON.stringify(s.payload)}</td></tr>)}</tbody></table>
    </details>}
  </>
}

/** 状態を、照会か画面操作で知る設定。結果のどこに値があるかを選ぶ */
function SourceForm({ projectId, path, operations, source, onDone, onClose }: { projectId: string; path: string; operations: Operation[]; source: StateSource; onDone: () => void; onClose: () => void }): ReactNode {
  const batch = source.kind === 'batch'
  const [operationId, setOperation] = useState(source.operationId ?? '')
  const [inputs, setInputs] = useState(source.inputs)
  const [valuePath, setValuePath] = useState(source.valuePath)
  const { data: contracts } = useContracts(projectId, operationId ? [{ kind: 'operation', key: '', name: '', operationId, inputs: {}, assertions: [] }] : [])
  const contract = contracts?.get(operationId) ?? []
  const sources: Source[] = batch ? [{ group: '調べる業務日付', path: 'target.date', label: '業務日付（YYYY-MM-DD）', type: 'date' }, { group: '調べる業務日付', path: 'target.ymd', label: '業務日付（YYYYMMDD）', type: 'text' }] : []
  const operation = operations.find((o) => o.id === operationId)
  const usable = (o: Operation): boolean => o.enabled && (o.kind === 'query' || o.sideEffect === 'read')
  const word = operation?.kind === 'scenario' ? '操作' : '照会'
  const outputs = outputsOf(operation?.kind ?? 'query', contract)
  return (
    <div className="sync" role="region" aria-label="知る方法の設定">
      <h3>{batch ? (source.version ? `バッチ「${source.key}」` : 'バッチの追加') : '業務日付'}を知る方法</h3>
      <Form submit="保存する" onSubmit={async (v) => {
        const key = batch ? source.key || v.key!.trim() : ''
        await api('PUT', `${path}/state/source?kind=${source.kind}&key=${encodeURIComponent(key)}`, { version: source.version, body: { operationId: operationId || null, inputs: operationId ? inputs : {}, valuePath: operationId ? valuePath : '', successValue: v.successValue ?? '' } })
        onDone()
      }}>
        {(issue) => <>
          {batch && !source.version && <Field label="バッチの名前" hint="シナリオの待機で、この名前を指定します" issue={issue('key')}>{(p) => <input {...p} name="key" required />}</Field>}
          <Field label="方法" hint="画面操作は、「参照だけ」に分類したものを選べます。DB照会より時間がかかります" issue={issue('operationId')}>{(p) => <select {...p} value={operationId} onChange={(e) => { setOperation(e.target.value); setInputs({}); setValuePath('') }}><option value="">手動で登録するか、通知を受ける</option>{(['query', 'scenario'] as const).map((kind) => <optgroup key={kind} label={METHOD[kind]}>{operations.filter((o) => o.kind === kind && (usable(o) || o.id === source.operationId)).map((o) => <option key={o.id} value={o.id}>{METHOD[kind]}: {o.summary || o.externalId}{!usable(o) && '（いまは使えません）'}</option>)}</optgroup>)}</select>}</Field>
          {operationId && <>
            {operation?.kind === 'scenario' && <p className="muted">シナリオが待っている間、約3分おきに実行します。接続先の同時実行数を1つ使います。{inputsOf(contract).some((f) => f.secret) && 'パスワードは「参照…」から、秘密値として登録した環境別の値を選んでください。'}</p>}
            {inputsOf(contract).map((f) => <div key={f.path} className="line"><span>{word}の入力 {f.label}{f.required && <em>*</em>}</span><BindingField projectId={projectId} label={`${word}の入力 ${f.label}`} sources={sources} optional type={columnType(f).type} value={inputs[f.path]} onChange={(b) => { const { [f.path]: _, ...rest } = inputs; setInputs(b ? { ...rest, [f.path]: b } : rest) }} /></div>)}
            {issue('inputs') && <p className="bad">{issue('inputs')}</p>}
            <Field label={batch ? '状態のある項目' : '業務日付のある項目'} issue={issue('valuePath')}>{(p) => <select {...p} value={valuePath} required onChange={(e) => setValuePath(e.target.value)}><option value="">（選んでください）</option>{valuePath && !outputs.some((o) => o.path === valuePath) && <option value={valuePath}>{valuePath}</option>}{outputs.map((o) => <option key={o.path} value={o.path}>{o.label}</option>)}</select>}</Field>
            {batch && <Field label="正常終了とみなす値" issue={issue('successValue')}>{(p) => <input {...p} name="successValue" defaultValue={source.successValue} required />}</Field>}
          </>}
        </>}
      </Form>
      <button onClick={onClose}>やめる</button>
    </div>
  )
}

function Calendars({ base, calendars, admin, onChanged }: { base: string; calendars: Calendar[]; admin: boolean; onChanged: () => void }): ReactNode {
  const [editing, setEditing] = useState<Calendar>()
  const [error, setError] = useState<unknown>()
  return (
    <section aria-label="営業日カレンダー">
      <h2>営業日カレンダー</h2>
      <p className="muted">D+1、D+2 が何日になるかを決めます。変えても、動いている実行の日付は変わりません。</p>
      <ErrorNote error={error} />
      <table className="list">
        <thead><tr><th>名前</th><th>休みの曜日</th><th>例外の日</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {calendars.map((c) => <tr key={c.id}><td>{c.name}</td><td>{c.closedWeekdays.map((d) => WEEK[d]).join('・') || 'なし'}</td><td>{c.exceptions.length.toLocaleString()}日</td><td className="actions">{admin && <><button aria-label={`${c.name}を編集`} onClick={() => setEditing(c)}>編集</button><button aria-label={`${c.name}を削除`} onClick={() => { if (confirm(`${c.name} を削除しますか？`)) { setError(undefined); api('DELETE', `${base}/calendars/${c.id}`, { version: c.version }).then(onChanged, setError) } }}>削除</button></>}</td></tr>)}
          {calendars.length === 0 && <tr><td colSpan={4} className="muted">まだありません</td></tr>}
        </tbody>
      </table>
      {admin && !editing && <button onClick={() => setEditing({ id: '', name: '', closedWeekdays: [0, 6], exceptions: [], version: 0 })}>＋ カレンダー</button>}
      {editing && <CalendarForm key={editing.id} base={base} calendar={editing} onClose={() => setEditing(undefined)} onDone={() => { setEditing(undefined); onChanged() }} />}
    </section>
  )
}

const line = (e: Calendar['exceptions'][number]): string => [e.day, e.isBusinessDay ? '営業' : '休', e.note].filter(Boolean).join(' ')
/** 1行に「日付 休|営業 メモ」。Excel から列ごと貼り付けられるよう、区切りは空白・タブ・コンマとする */
export function parseExceptions(text: string): { items: Calendar['exceptions']; bad: string | undefined } {
  const items: Calendar['exceptions'] = []
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue
    const [date = '', kind = '', ...note] = raw.trim().split(/[\s,、]+/)
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(date)
    const day = m && `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`
    const open = /^営業日?$/.test(kind)
    if (!day || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return { items, bad: raw }
    items.push({ day, isBusinessDay: open, note: (open || /^休(業?日)?$/.test(kind) ? note : [kind, ...note]).join(' ').trim() })
  }
  return { items, bad: undefined }
}

function CalendarForm({ base, calendar, onDone, onClose }: { base: string; calendar: Calendar; onDone: () => void; onClose: () => void }): ReactNode {
  const [text, setText] = useState(calendar.exceptions.map(line).join('\n'))
  const parsed = parseExceptions(text)
  return (
    <div className="sync" role="region" aria-label="カレンダーの編集">
      <Form submit="保存する" onSubmit={async (v) => {
        if (parsed.bad) return
        const body = { name: v.name, closedWeekdays: WEEK.flatMap((_, d) => (v[`w${d}`] ? [d] : [])), exceptions: parsed.items }
        await (calendar.id ? api('PUT', `${base}/calendars/${calendar.id}`, { version: calendar.version, body }) : api('POST', `${base}/calendars`, { body }))
        onDone()
      }}>
        {(issue) => <>
          <Field label="カレンダーの名前" issue={issue('name')}>{(p) => <input {...p} name="name" defaultValue={calendar.name} required />}</Field>
          <div className="line" role="group" aria-label="休みの曜日">休みの曜日{WEEK.map((w, d) => <label key={w} className="check"><input type="checkbox" name={`w${d}`} defaultChecked={calendar.closedWeekdays.includes(d)} />{w}</label>)}</div>
          {issue('closedWeekdays') && <p className="bad">{issue('closedWeekdays')}</p>}
          <Field label="例外の日" hint="1行に1日。「2026-11-03 休 文化の日」「2026-11-07 営業」。「休」は省略できます" issue={parsed.bad ? `読めない行があります: ${parsed.bad}` : issue('exceptions')}>{(p) => <textarea {...p} rows={8} cols={50} value={text} onChange={(e) => setText(e.target.value)} />}</Field>
          <small className="muted">{parsed.items.length.toLocaleString()}日</small>
        </>}
      </Form>
      <button onClick={onClose}>やめる</button>
    </div>
  )
}
