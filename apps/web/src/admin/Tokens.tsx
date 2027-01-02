import { hasRole, type ProjectRole, ROLE_NAMES } from '@pws/shared'
import { type ReactNode, useCallback, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { useLoad } from '../useLoad'

type Scope = 'notify' | 'api'
interface Token { id: string; name: string; tokenPrefix: string; role: ProjectRole; scope: Scope; mine: boolean; owner: string; expiresAt: string; expired?: boolean; revokedAt: string | null; lastUsedAt: string | null }
const SCOPES: Record<Scope, string> = { notify: '通知だけ', api: '資産と実行（AI・CI）' }
const time = (v: string): string => new Date(v).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' })

/** 外部の仕組みやAIが、本人の代わりに使うトークン */
export function Tokens({ projectId, role }: { projectId: string; role: ProjectRole }): ReactNode {
  const path = `/projects/${projectId}/tokens`
  const { data, error, reload } = useLoad(useCallback(async (signal: AbortSignal) => (await api<{ items: Token[] }>('GET', path, { signal })).items.map((t) => ({ ...t, expired: Date.parse(t.expiresAt) < Date.now() })), [path]))
  const [created, setCreated] = useState<{ token: string; scope: Scope }>()
  const [scope, setScope] = useState<Scope>(hasRole(role, 'executor') ? 'notify' : 'api')
  const [failure, setFailure] = useState<unknown>()
  const admin = hasRole(role, 'admin')
  const state = (t: Token): string => (t.revokedAt ? '失効' : t.expired ? '期限切れ' : '有効')
  // 管理者の操作は、トークンではできない
  const roles = (['viewer', 'executor', 'designer'] as const).filter((r) => hasRole(role, r))
  return (
    <section aria-label="APIトークン">
      <h2>APIトークン</h2>
      <p className="muted">外部の仕組みが、あなたの代わりにこのプロジェクトを使うための鍵です。「通知だけ」はバッチの完了や業務日付の登録に、「資産と実行」は AI（MCP）や CI からの登録・実行に使います。所属の管理、接続先の設定、手動判定、結果不明の確定は、トークンではできません。{admin ? '管理者には、全員のトークンが見えます。' : ''}</p>
      <ErrorNote error={failure ?? error} />
      {created && <div className="sync" role="status">
        <p><b>発行しました。この文字列は、もう一度表示できません。今コピーしてください。</b></p>
        <p><code>{created.token}</code> <button onClick={() => void navigator.clipboard.writeText(created.token)}>コピー</button> <button onClick={() => setCreated(undefined)}>閉じる</button></p>
        {created.scope === 'api' && <p className="muted">MCP の接続先は <code>{location.origin}/mcp</code>（Streamable HTTP）です。ヘッダー <code>Authorization: Bearer 発行した文字列</code> を付けてください。</p>}
      </div>}
      <table className="list">
        <thead><tr><th>用途</th><th>使い道</th><th>役割</th><th>先頭の文字</th>{admin && <th>発行者</th>}<th>期限</th><th>最後の使用</th><th>状態</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {data?.map((t) => <tr key={t.id}><td>{t.name}</td><td>{SCOPES[t.scope]}</td><td>{t.scope === 'api' ? ROLE_NAMES[t.role] : '—'}</td><td><code>{t.tokenPrefix}…</code></td>{admin && <td>{t.owner}</td>}<td>{time(t.expiresAt)}</td><td>{t.lastUsedAt ? time(t.lastUsedAt) : '—'}</td><td>{state(t)}</td><td className="actions">{state(t) === '有効' && <button aria-label={`${t.name}を失効`} onClick={() => { if (confirm(`「${t.name}」を失効しますか？ このトークンを使う仕組みは、すぐに使えなくなります`)) { setFailure(undefined); api('POST', `${path}/${t.id}/revoke`).then(reload, setFailure) } }}>失効</button>}</td></tr>)}
          {data?.length === 0 && <tr><td colSpan={9} className="muted">まだありません</td></tr>}
        </tbody>
      </table>
      <Form className="form line" submit="発行する" onSubmit={async (v, form) => { setCreated({ token: (await api<{ token: string }>('POST', path, { body: { name: v.name, days: Number(v.days), scope, ...(scope === 'api' && { role: v.role }) } })).token, scope }); form.reset(); reload() }}>
        {(issue) => <>
          <Field label="トークンの用途" hint={scope === 'api' ? '例: テスト設計のAI' : '例: 夜間バッチの完了通知'} issue={issue('name')}>{(p) => <input {...p} name="name" required />}</Field>
          <Field label="使い道">{(p) => <select {...p} value={scope} onChange={(e) => setScope(e.target.value as Scope)}>{(hasRole(role, 'executor') ? ['notify', 'api'] as const : ['api'] as const).map((s) => <option key={s} value={s}>{SCOPES[s]}</option>)}</select>}</Field>
          {scope === 'api' && <Field label="トークンの役割" hint="必要な範囲に絞ってください">{(p) => <select {...p} name="role" defaultValue="viewer">{roles.map((r) => <option key={r} value={r}>{ROLE_NAMES[r]}</option>)}</select>}</Field>}
          <Field label="有効な日数" issue={issue('days')}>{(p) => <input {...p} name="days" type="number" min={1} max={365} defaultValue={90} required />}</Field>
        </>}
      </Form>
    </section>
  )
}
