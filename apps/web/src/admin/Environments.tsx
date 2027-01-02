import { formatCell, hasRole, parseCell, type CellValue, type ColumnType, type ProjectRole } from '@pws/shared'
import { type ReactNode, useCallback, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { useLoad } from '../useLoad'

interface System { id: string; code: string; name: string; version: number }
interface Endpoint { systemId: string; apiBaseUrl: string; authSecret: string | null; maxConcurrency: number; allowSensitive: boolean; enabled: boolean; version: number; lastSyncedAt: string | null
  health: { ok: boolean; message: string | null; checkedAt: string } | null; builds: Partial<Record<BuildKind, { value: string; observedAt: string }>>
}
type BuildKind = 'system' | 'db' | 'api'
interface Environment { id: string; name: string; version: number; endpoints: Endpoint[] }
interface OperationRef { kind: 'scenario' | 'query'; externalId: string; summary: string }
interface Change { side: 'input' | 'output'; path: string; before: string | null; after: string | null }
interface SyncResult {
  added: OperationRef[]; missing: OperationRef[]; restored: OperationRef[]; unchanged: number; changed: (OperationRef & { changes: Change[] })[]
  affectedSpecs: { id: string; code: string; name: string }[]; issues: { path: string; message: string }[]
}
interface Operation extends OperationRef { id: string; systemId: string; category: string | null; sideEffect: 'read' | 'write' | 'unclassified'; enabled: boolean; version: number; environments: { environmentId: string; missing: boolean }[] }
interface EnvValue { key: string; value: CellValue | null; secretName: string | null; version: number }

const BUILDS: Record<BuildKind, string> = { system: '対象システムの版', db: 'DB構成の版', api: '自動化（playwright-api とシナリオ）の版' }
const EFFECTS = { unclassified: '未分類（更新として扱う）', read: '参照だけ', write: '更新する' } as const
const time = (v: string | null): string => (v ? new Date(v).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }) : '未同期')

/** 操作の結果を1か所に表示し、終わったら読み直す */
function useAction(done: () => void): { error: unknown; busy: boolean; run: (work: () => Promise<unknown>) => Promise<void> } {
  const [error, setError] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const run = async (work: () => Promise<unknown>): Promise<void> => {
    setError(undefined)
    setBusy(true)
    try {
      await work()
      done()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return { error, busy, run }
}

export function Environments({ projectId, role }: { projectId: string; role: ProjectRole }): ReactNode {
  const base = `/projects/${projectId}`
  const admin = hasRole(role, 'admin')
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [systems, environments, operations, secrets] = await Promise.all([
      api<{ items: System[] }>('GET', `${base}/systems`, { signal }), api<{ items: Environment[] }>('GET', `${base}/environments`, { signal }),
      api<{ items: Operation[] }>('GET', `${base}/operations`, { signal }), admin ? api<{ items: { name: string; updatedAt: string }[] }>('GET', `${base}/secrets`, { signal }) : { items: [] },
    ])
    return { systems: systems.items, environments: environments.items, operations: operations.items, secrets: secrets.items }
  }, [base, admin]))
  const [editing, setEditing] = useState<string>()
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  const { systems, environments, operations, secrets } = data
  return (
    <>
      <ErrorNote error={error} />
      <section aria-label="環境と接続先">
        <h2>環境と接続先</h2>
        <p className="muted">環境ごとに、対象システムを操作する playwright-api の接続先を登録します。</p>
        {environments.length > 0 && systems.length > 0 && (
          <table className="list">
            <thead><tr><th>環境</th><th>対象システム</th><th>接続先</th><th>稼働</th><th>入っている版</th><th>最終同期</th><th><span className="sr-only">操作</span></th></tr></thead>
            <tbody>
              {environments.flatMap((env) => systems.map((system) => {
                const endpoint = env.endpoints.find((e) => e.systemId === system.id)
                const key = `${env.id}/${system.id}`
                return (
                  <EndpointRow
                    key={key} {...{ env, system, endpoint, admin, secrets }} path={`${base}/environments/${env.id}/endpoints/${system.id}`} canSync={hasRole(role, 'designer')} canRecord={hasRole(role, 'executor')}
                    editing={editing === key} onEdit={(on) => setEditing(on ? key : undefined)} onChanged={reload}
                  />
                )
              }))}
            </tbody>
          </table>
        )}
        {admin && environments.length + systems.length > 0 && (
          <details>
            <summary>名称の変更・保管</summary>
            <p className="muted">使わなくなったものは保管します。過去の実行の記録は残ります。</p>
            <table className="list"><tbody>
              {environments.map((e) => <Rename key={e.id} kind="環境" item={e} path={`${base}/environments/${e.id}`} onChanged={reload} />)}
              {systems.map((s) => <Rename key={s.id} kind="対象システム" item={s} path={`${base}/systems/${s.id}`} onChanged={reload} />)}
            </tbody></table>
          </details>
        )}
        {admin && (
          <div className="columns">
            <div>
              <h3>環境の追加</h3>
              <Form className="form line" submit="追加する" onSubmit={async (v, form) => { await api('POST', `${base}/environments`, { body: { name: v.name } }); form.reset(); reload() }}>
                {(issue) => <Field label="環境名" hint="例: ST、UAT" issue={issue('name')}>{(p) => <input {...p} name="name" required />}</Field>}
              </Form>
            </div>
            <div>
              <h3>対象システムの追加</h3>
              <Form className="form line" submit="追加する" onSubmit={async (v, form) => { await api('POST', `${base}/systems`, { body: v }); form.reset(); reload() }}>
                {(issue) => <>
                  <Field label="システムのコード" hint="英数字と _ -" issue={issue('code')}>{(p) => <input {...p} name="code" required />}</Field>
                  <Field label="システムの名称" issue={issue('name')}>{(p) => <input {...p} name="name" required />}</Field>
                </>}
              </Form>
            </div>
          </div>
        )}
      </section>
      <Operations canEdit={hasRole(role, 'designer')} {...{ base, admin, operations, systems, environments }} onChanged={reload} />
      {environments.length > 0 && <EnvValues key={environments.map((e) => e.id).join()} {...{ base, admin, environments, secrets }} />}
      {admin && <Secrets base={base} secrets={secrets} onChanged={reload} />}
    </>
  )
}

function Rename({ kind, item, path, onChanged }: { kind: string; item: { id: string; name: string; version: number }; path: string; onChanged: () => void }): ReactNode {
  const { error, busy, run } = useAction(onChanged)
  const [name, setName] = useState(item.name)
  return (
    <tr>
      <td>{kind}</td>
      <td><input aria-label={`${kind} ${item.name} の名称`} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} /><ErrorNote error={error} /></td>
      <td className="actions">
        <button disabled={busy || name.trim() === '' || name === item.name} onClick={() => void run(() => api('PATCH', path, { version: item.version, body: { name } }))}>名称を変更</button>
        <button disabled={busy} aria-label={`${kind} ${item.name} を保管`} onClick={() => confirm(`${kind}「${item.name}」を保管しますか？ 一覧から消え、新しい実行には使えなくなります。過去の記録は残ります。`) && void run(() => api('PATCH', path, { version: item.version, body: { archived: true } }))}>保管する</button>
      </td>
    </tr>
  )
}

/** 環境に入っている版。実行の記録に残り、後から、どの版で試したかが分かる */
function BuildEditor({ path, endpoint, onSaved }: { path: string; endpoint: Endpoint; onSaved: () => void }): ReactNode {
  const { data, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: { kind: BuildKind; value: string; observedAt: string; recordedBy: string | null }[] }>('GET', `${path}/builds`, { signal }), [path]))
  return <>
    <p className="muted">対象システムを入れ替えたときに記録します。これから始まる操作の記録に残り、どの版で試したかを後から確かめられます。</p>
    <Form className="form line" submit="版を記録する" onSubmit={async (v) => { await api('PUT', `${path}/builds`, { body: v }); reload(); onSaved() }}>
      {(issue) => (Object.keys(BUILDS) as BuildKind[]).map((k) => <Field key={k} label={BUILDS[k]} hint="例: 2.3.1、a1b2c3d" issue={issue(k)}>{(p) => <input {...p} name={k} maxLength={200} defaultValue={endpoint.builds[k]?.value ?? ''} />}</Field>)}
    </Form>
    {data && data.items.length > 0 && <table className="list" aria-label="版の履歴"><thead><tr><th>日時</th><th>種類</th><th>版</th><th>記録</th></tr></thead>
      <tbody>{data.items.map((b, i) => <tr key={i}><td>{time(b.observedAt)}</td><td>{BUILDS[b.kind]}</td><td>{b.value || <span className="muted">（消去）</span>}</td><td>{b.recordedBy ?? '自動'}</td></tr>)}</tbody></table>}
  </>
}

function EndpointRow({ env, system, endpoint, path, admin, canSync, canRecord, secrets, editing, onEdit, onChanged }: {
  env: Environment; system: System; endpoint: Endpoint | undefined; path: string; admin: boolean; canSync: boolean; canRecord: boolean; secrets: { name: string }[]
  editing: boolean; onEdit: (on: boolean) => void; onChanged: () => void
}): ReactNode {
  const [sync, setSync] = useState<{ result: SyncResult; applied: boolean }>()
  const [check, setCheck] = useState<{ ok: boolean; message: string; elapsedMs: number }>()
  const [builds, setBuilds] = useState(false)
  const { error, busy, run } = useAction(() => {})
  const doSync = (dryRun: boolean): Promise<void> => run(async () => {
    setSync({ result: await api<SyncResult>('POST', `${path}/sync?dryRun=${dryRun}`), applied: !dryRun })
    if (!dryRun) onChanged()
  })
  const label = `${env.name}の${system.name}`
  return (
    <>
      <tr>
        <td>{env.name}</td><td>{system.name}</td>
        <td>{endpoint ? <>{endpoint.apiBaseUrl}{!endpoint.enabled && <small className="muted">（停止中）</small>}</> : <span className="muted">未登録</span>}</td>
        <td>{endpoint?.enabled && (endpoint.health ? <span className={endpoint.health.ok ? 'good' : 'bad'} title={`${time(endpoint.health.checkedAt)} に確認。5分ごとに確かめます`}>{endpoint.health.ok ? '稼働中' : `応答なし: ${endpoint.health.message ?? ''}`}</span> : <span className="muted">未確認</span>)}</td>
        <td>{endpoint && (Object.keys(BUILDS) as BuildKind[]).filter((k) => endpoint.builds[k]).map((k) => <div key={k} title={BUILDS[k]}><small className="muted">{{ system: '対象', db: 'DB', api: '自動化' }[k]}</small> {endpoint.builds[k]!.value}</div>)}</td>
        <td>{endpoint && time(endpoint.lastSyncedAt)}</td>
        <td className="actions">
          {endpoint && admin && <button disabled={busy} aria-label={`${label}の疎通確認`} onClick={() => void run(async () => { setCheck(await api('POST', `${path}/check`)); onChanged() })}>疎通確認</button>}
          {endpoint && canSync && <button disabled={busy} aria-label={`${label}の操作を同期`} onClick={() => void doSync(true)}>操作を同期…</button>}
          {endpoint && canRecord && <button aria-expanded={builds} aria-label={`${label}の版を記録`} onClick={() => setBuilds(!builds)}>版</button>}
          {admin && <button aria-expanded={editing} aria-label={`${label}の接続先を設定`} onClick={() => onEdit(!editing)}>設定</button>}
        </td>
      </tr>
      {(error !== undefined || check || sync || editing || (builds && endpoint)) && (
        <tr><td colSpan={7} className="detail">
          <ErrorNote error={error} />
          {check && <p role="status" className={check.ok ? 'good' : 'bad'}>{check.message}{check.ok && `（${check.elapsedMs} ms）`}</p>}
          {sync && <SyncReport {...sync} busy={busy} onApply={() => void doSync(false)} onClose={() => setSync(undefined)} />}
          {builds && endpoint && <BuildEditor path={path} endpoint={endpoint} onSaved={onChanged} />}
          {editing && (
            <Form submit="保存する" onSubmit={async (v) => {
              await api('PUT', path, { version: endpoint?.version ?? 0, body: { apiBaseUrl: v.apiBaseUrl, authSecret: v.authSecret || null, maxConcurrency: Number(v.maxConcurrency), allowSensitive: v.allowSensitive === 'on', enabled: v.enabled === 'on' } })
              setCheck(undefined)
              onEdit(false)
              onChanged()
            }}>
              {(issue) => <>
                <Field label="接続先のURL" issue={issue('apiBaseUrl')}>{(p) => <input {...p} name="apiBaseUrl" className="wide" defaultValue={endpoint?.apiBaseUrl ?? 'http://'} required />}</Field>
                <Field label="同時に実行する件数" hint="接続先の MAX_CONCURRENCY に合わせます" issue={issue('maxConcurrency')}>{(p) => <input {...p} name="maxConcurrency" type="number" min={1} max={100} defaultValue={endpoint?.maxConcurrency ?? 1} required />}</Field>
                <Field label="認証に使う秘密値" issue={issue('authSecret')}>{(p) => (
                  <select {...p} name="authSecret" defaultValue={endpoint?.authSecret ?? ''}><option value="">使わない</option>{secrets.map((s) => <option key={s.name}>{s.name}</option>)}</select>
                )}</Field>
                <label className="check"><input type="checkbox" name="allowSensitive" defaultChecked={endpoint?.allowSensitive ?? false} />機密の値を送ることを許可する</label>
                <small className="muted">playwright-api は受け取った値を平文で保存し、認証なしで返します。保存先と通信を保護できる場合だけ許可してください。</small>
                <label className="check"><input type="checkbox" name="enabled" defaultChecked={endpoint?.enabled ?? true} />この接続先での実行を許可する</label>
              </>}
            </Form>
          )}
        </td></tr>
      )}
    </>
  )
}

function SyncReport({ result: r, applied, busy, onApply, onClose }: { result: SyncResult; applied: boolean; busy: boolean; onApply: () => void; onClose: () => void }): ReactNode {
  const none = r.added.length + r.changed.length + r.missing.length + r.restored.length === 0
  const refs = (title: string, items: OperationRef[]): ReactNode => items.length > 0 && <p><b>{title} {items.length}件</b>: {items.map((i) => `${i.externalId}（${i.summary}）`).join('、')}</p>
  return (
    <div className="sync" role="region" aria-label="同期の内容">
      {applied && <p role="status" className="good">同期しました</p>}
      {none ? <p>変更はありません（{r.unchanged}件が一致）</p> : (
        <>
          {refs('追加', r.added)}{refs('復活', r.restored)}{refs('接続先から消えた操作', r.missing)}
          {r.changed.map((c) => (
            <div key={c.externalId}>
              <p><b>変更</b>: {c.externalId}（{c.summary}）</p>
              <ul>{c.changes.map((d) => <li key={d.side + d.path}>{d.side === 'input' ? '入力' : '出力'} <code>{d.path}</code>: {d.before ?? 'なし'} → {d.after ?? 'なし'}</li>)}</ul>
            </div>
          ))}
          {r.affectedSpecs.length > 0 && <p className="bad"><b>影響するテスト仕様 {r.affectedSpecs.length}件</b>: {r.affectedSpecs.map((s) => `${s.code} ${s.name}`).join('、')}</p>}
        </>
      )}
      {r.issues.map((i) => <p key={i.path} className="bad">{i.path}: {i.message}</p>)}
      <div className="line">
        {!applied && !none && <button className="primary" disabled={busy} onClick={onApply}>この内容で同期する</button>}
        <button onClick={onClose}>閉じる</button>
      </div>
    </div>
  )
}

function Operations({ base, admin, canEdit, operations, systems, environments, onChanged }: { base: string; admin: boolean; canEdit: boolean; operations: Operation[]; systems: System[]; environments: Environment[]; onChanged: () => void }): ReactNode {
  const { error, run } = useAction(onChanged)
  return (
    <section aria-label="操作の目録">
      <h2>操作の目録</h2>
      <p className="muted">「参照だけ」の操作は、通信が途切れたとき自動で送り直します。登録や更新を行う操作を「参照だけ」にすると、二重に登録されることがあります。</p>
      <ErrorNote error={error} />
      {operations.length === 0 ? <p className="empty">接続先を登録して「操作を同期」を行うと、ここに表示されます</p> : (
        <table className="list">
          <thead><tr><th>操作</th><th>説明</th><th>対象システム</th><th>種類</th><th>使える環境</th><th>業務の分類</th><th>副作用</th><th>利用</th></tr></thead>
          <tbody>
            {operations.map((o) => (
              <tr key={o.id}>
                <td><code>{o.externalId}</code></td><td>{o.summary}</td><td>{systems.find((s) => s.id === o.systemId)?.name}</td><td>{o.kind === 'scenario' ? '画面操作' : 'DB照会'}</td>
                <td>{o.environments.map((l) => {
                  const env = environments.find((e) => e.id === l.environmentId)
                  return env && <span key={env.id} className={l.missing ? 'bad' : ''}>{env.name}{l.missing && '（接続先に存在しない）'} </span>
                })}</td>
                <td><input
                  style={{ width: 140 }} key={o.version} aria-label={`${o.externalId}の業務の分類`} defaultValue={o.category ?? ''} disabled={!canEdit} maxLength={200} placeholder="例: 受注"
                  onBlur={(e) => { const category = e.target.value.trim() || null; if (category !== o.category) void run(() => api('PATCH', `${base}/operations/${o.id}`, { version: o.version, body: { category } })) }}
                /></td>
                <td>
                  <select
                    aria-label={`${o.externalId}の副作用`} value={o.sideEffect} disabled={!admin}
                    onChange={(e) => void run(() => api('PATCH', `${base}/operations/${o.id}`, { version: o.version, body: { sideEffect: e.target.value } }))}
                  >
                    {Object.entries(EFFECTS).map(([k, name]) => <option key={k} value={k}>{name}</option>)}
                  </select>
                </td>
                <td><label className="check"><input
                  type="checkbox" aria-label={`${o.externalId}を使えるようにする`} checked={o.enabled} disabled={!admin}
                  onChange={(e) => (e.target.checked || confirm(`${o.externalId} を使えなくしますか？ この操作を使う手順は、実行できなくなります。`)) && void run(() => api('PATCH', `${base}/operations/${o.id}`, { version: o.version, body: { enabled: !o.enabled } }))}
                />{o.enabled ? '使える' : <span className="bad">停止中</span>}</label></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function EnvValues({ base, admin, environments, secrets }: { base: string; admin: boolean; environments: Environment[]; secrets: { name: string }[] }): ReactNode {
  const [envId, setEnvId] = useState(environments[0]!.id)
  const path = `${base}/environments/${envId}/values`
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: EnvValue[] }>('GET', path, { signal }), [path]))
  const action = useAction(reload)
  const [kind, setKind] = useState('text')
  const secretName = kind.startsWith('secret:') ? kind.slice(7) : ''
  return (
    <section aria-label="環境別の値">
      <h2>環境別の値</h2>
      <p className="muted">ケースからは <code>{'${env.名前}'}</code> で参照します。同じケースを環境ごとの値で実行できます。</p>
      <ErrorNote error={action.error ?? error} />
      <div className="line"><label>環境 <select aria-label="値を表示する環境" value={envId} onChange={(e) => setEnvId(e.target.value)}>{environments.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label></div>
      <table className="list">
        <thead><tr><th>名前</th><th>値</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {data?.items.map((v) => (
            <tr key={v.key}>
              <td><code>{v.key}</code></td><td>{v.secretName ? <>秘密値 <code>{v.secretName}</code></> : v.value && formatCell(v.value)}</td>
              <td className="actions">{admin && <button aria-label={`${v.key}を削除`} onClick={() => confirm(`${v.key} を削除しますか？`) && void action.run(() => api('DELETE', `${path}/${v.key}`))}>削除</button>}</td>
            </tr>
          ))}
          {data?.items.length === 0 && <tr><td colSpan={3} className="muted">この環境の値はまだありません</td></tr>}
        </tbody>
      </table>
      {admin && (
        <Form className="form line" submit="設定する" onSubmit={async (v, form) => {
          const key = v.key!
          await api('PUT', `${path}/${encodeURIComponent(key)}`, {
            version: data?.items.find((i) => i.key === key)?.version ?? 0,
            body: secretName ? { secretName } : { value: parseCell(v.value ?? '', { type: kind as ColumnType }) },
          })
          form.reset()
          setKind('text')
          reload()
        }}>
          {(issue) => <>
            <Field label="値の名前" hint="同じ名前なら上書きします" issue={issue('key')}>{(p) => <input {...p} name="key" required />}</Field>
            <Field label="値の種類">{(p) => <select {...p} value={kind} onChange={(e) => setKind(e.target.value)}><option value="text">文字</option><option value="number">数値</option><option value="date">日付</option><option value="boolean">真偽</option>{secrets.map((s) => <option key={s.name} value={`secret:${s.name}`}>秘密値 {s.name}</option>)}</select>}</Field>
            {secretName === '' && <Field label="値" hint="表記はケース表と同じです" issue={issue('value')}>{(p) => <input {...p} name="value" />}</Field>}
          </>}
        </Form>
      )}
    </section>
  )
}

function Secrets({ base, secrets, onChanged }: { base: string; secrets: { name: string; updatedAt: string }[]; onChanged: () => void }): ReactNode {
  const { error, run } = useAction(onChanged)
  return (
    <section aria-label="秘密値">
      <h2>秘密値</h2>
      <p className="muted">パスワードやトークンを暗号化して保存します。登録した値は、管理者も画面で見ることはできません。</p>
      <ErrorNote error={error} />
      <table className="list">
        <thead><tr><th>名前</th><th>更新日時</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {secrets.map((s) => (
            <tr key={s.name}><td><code>{s.name}</code></td><td>{time(s.updatedAt)}</td>
              <td className="actions"><button aria-label={`${s.name}を削除`} onClick={() => confirm(`${s.name} を削除しますか？`) && void run(() => api('DELETE', `${base}/secrets/${s.name}`))}>削除</button></td></tr>
          ))}
          {secrets.length === 0 && <tr><td colSpan={3} className="muted">まだありません</td></tr>}
        </tbody>
      </table>
      <Form className="form line" submit="設定する" onSubmit={async (v, form) => { await api('PUT', `${base}/secrets/${encodeURIComponent(v.name!)}`, { body: { value: v.value } }); form.reset(); onChanged() }}>
        {(issue) => <>
          <Field label="秘密値の名前" hint="同じ名前なら上書きします" issue={issue('name')}>{(p) => <input {...p} name="name" required />}</Field>
          <Field label="秘密の値" issue={issue('value')}>{(p) => <input {...p} name="value" type="password" autoComplete="new-password" required />}</Field>
        </>}
      </Form>
    </section>
  )
}
