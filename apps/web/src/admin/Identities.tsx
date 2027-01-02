import { parseCsv } from '@pws/shared'
import { type ReactNode, useCallback, useState } from 'react'
import type { Methods } from '../account/sso'
import { api } from '../api'
import { ErrorNote } from '../form'
import { shortTime } from '../format'
import { useLoad } from '../useLoad'
import type { User } from './SystemAdmin'

interface Pending { id: string; provider: 'ldap' | 'oidc'; name: string | null; displayName: string; email: string | null; groups: string[]; lastSeenAt: string }
export const methodName = (methods: Methods | undefined, provider: 'ldap' | 'oidc'): string => methods?.[provider] ?? { ldap: 'LDAP', oidc: 'OIDC' }[provider]
const nameOf = (u: User): string => `${u.displayName}（${u.loginName ?? u.identities[0]?.name ?? u.email ?? '利用者名なし'}）`

/** 認証はできたが、まだ利用者になっていない人。GUID などを調べずに、ここから結び付ける */
export function PendingPeople({ methods, users, onChanged }: { methods: Methods | undefined; users: readonly User[]; onChanged: () => void }): ReactNode {
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Pending[] }>('GET', '/pending-identities', { signal }), []))
  const [failure, setFailure] = useState<unknown>()
  const [linking, setLinking] = useState<Pending>()
  const [target, setTarget] = useState('')
  if (!data?.items.length && !methods?.ldap && !methods?.oidc) return null
  const run = async (work: Promise<unknown>): Promise<void> => {
    setFailure(undefined)
    await work.then(() => setLinking(undefined), setFailure)
    reload()
    onChanged()
  }
  /** 候補を示すだけで、同じ人かどうかは管理者が決める */
  const guess = (p: Pending): string => {
    const same = users.filter((u) => (u.email && u.email === p.email) || u.displayName === p.displayName || (u.loginName && u.loginName === p.name))
    return same.length === 1 ? nameOf(same[0]!) : ''
  }
  const chosen = users.filter((u) => nameOf(u) === target)
  return (
    <section aria-label="初めてログインした人">
      <h2>初めてログインした人</h2>
      <p className="muted">社内の認証は通りましたが、このシステムの利用者になっていない人です。利用者にするまで入れません。すでに利用者がいる人は、その利用者に結び付けると、所属と履歴を引き継ぎます。</p>
      <ErrorNote error={failure ?? error} />
      <table className="list">
        <thead><tr><th>名前</th><th>ログインの方法</th><th>アカウント</th><th>メール</th><th>最後に試した日時</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {data?.items.map((p) => (
            <tr key={p.id}>
              <td>{p.displayName}</td><td>{methodName(methods, p.provider)}</td><td title={p.groups.length > 0 ? `グループ: ${p.groups.join('、')}` : undefined}>{p.name}</td><td>{p.email}</td><td>{shortTime(p.lastSeenAt)}</td>
              <td className="actions">
                <button onClick={() => void run(api('POST', `/pending-identities/${p.id}/accept`, { body: {} }))}>新しい利用者にする</button>
                <button aria-expanded={linking?.id === p.id} onClick={() => { setLinking(linking?.id === p.id ? undefined : p); setTarget(guess(p)) }}>既存の利用者に結び付ける</button>
                <button aria-label={`${p.displayName}を一覧から除く`} onClick={() => void run(api('DELETE', `/pending-identities/${p.id}`))}>除く</button>
              </td>
            </tr>
          ))}
          {data?.items.length === 0 && <tr><td colSpan={6} className="muted">いません</td></tr>}
        </tbody>
      </table>
      {linking && (
        <form className="line" onSubmit={(e) => { e.preventDefault(); if (chosen.length === 1) void run(api('POST', `/pending-identities/${linking.id}/accept`, { body: { userId: chosen[0]!.id } })) }}>
          <label htmlFor="link-user">{linking.displayName} を結び付ける利用者</label>
          <input id="link-user" list="link-users" autoFocus value={target} onChange={(e) => setTarget(e.target.value)} placeholder="名前か利用者名で選ぶ" />
          <datalist id="link-users">{users.filter((u) => !u.disabledAt).map((u) => <option key={u.id} value={nameOf(u)} />)}</datalist>
          <button className="primary" disabled={chosen.length !== 1}>結び付ける</button><button type="button" onClick={() => setLinking(undefined)}>やめる</button>
          {chosen.length > 1 && <span className="bad">同じ名前の利用者が複数います</span>}
        </form>
      )}
    </section>
  )
}

interface LinkResult { line: number; user: string; displayName: string | null; status: 'link' | 'same' | 'error'; message: string | null }
const STATUS = { link: '結び付ける', same: '結び付け済み', error: '誤り' } as const

/** 認証の方法を移すときに、利用者と新しい識別子をまとめて結び付ける */
export function BulkLink({ methods, onChanged }: { methods: Methods; onChanged: () => void }): ReactNode {
  const providers = (['oidc', 'ldap'] as const).filter((p) => methods[p])
  const [provider, setProvider] = useState<'ldap' | 'oidc'>(providers[0]!)
  const [text, setText] = useState('')
  const [result, setResult] = useState<{ applied: boolean; rows: LinkResult[] }>()
  const [failure, setFailure] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const rows = text.trim() === '' ? [] : (text.includes('\t') ? text.trim().split(/\r?\n/).map((l) => l.split('\t')) : parse(text)).map(([user = '', subject = '']) => ({ user: user.trim(), subject: subject.trim() })).filter((r) => r.user !== '' || r.subject !== '')
  const errors = result?.rows.filter((r) => r.status === 'error').length ?? 0
  const count = result?.rows.filter((r) => r.status === 'link').length ?? 0
  const send = async (dryRun: boolean): Promise<void> => {
    setBusy(true); setFailure(undefined)
    try {
      setResult(await api('POST', '/identities/import', { body: { provider, dryRun, rows } }))
      if (!dryRun) onChanged()
    } catch (err) { setFailure(err) } finally { setBusy(false) }
  }
  const change = (work: () => void): void => { work(); setResult(undefined) }
  return (
    <details className="block">
      <summary>社内アカウントをまとめて結び付ける</summary>
      <p className="muted">1行に「利用者名」と「識別子」を書きます。Excel から2列を貼り付けられます。識別子は、{provider === 'ldap' ? 'AD の objectGUID です' : 'IdP が返す sub の値です。IdP の管理者に確かめてください'}。確かめてから反映します。1件でも誤りがあれば、何も変えません。</p>
      <div className="line"><label>結び付ける先 <select value={provider} onChange={(e) => change(() => setProvider(e.target.value as 'ldap' | 'oidc'))}>{providers.map((p) => <option key={p} value={p}>{methods[p]}</option>)}</select></label></div>
      <textarea aria-label="結び付けの一覧" className="paste" rows={6} placeholder={'tanaka\t3f2a…\nsato\t9b1c…'} value={text} onChange={(e) => change(() => setText(e.target.value))} />
      <ErrorNote error={failure} />
      <div className="line">
        <button disabled={busy || rows.length === 0} onClick={() => void send(true)}>確かめる{rows.length > 0 && `（${rows.length.toLocaleString()}件）`}</button>
        <button className="primary" disabled={busy || !result || result.applied || errors > 0 || count === 0} onClick={() => void send(false)}>結び付ける{count > 0 && !result?.applied && `（${count.toLocaleString()}件）`}</button>
        {result && <span role="status" className={errors > 0 ? 'bad' : 'good'}>{errors > 0 ? `誤りが${errors.toLocaleString()}件あります。何も変えていません` : result.applied ? `${count.toLocaleString()}件を結び付けました` : '誤りはありません'}</span>}
      </div>
      {result && <div className="scroll"><table className="list"><thead><tr><th>行</th><th>利用者名</th><th>名前</th><th>結果</th></tr></thead><tbody>
        {[...result.rows].sort((a, b) => Number(b.status === 'error') - Number(a.status === 'error') || a.line - b.line).slice(0, 500).map((r) => <tr key={r.line} className={r.status === 'error' ? 'bad' : undefined}><td>{r.line}</td><td>{r.user}</td><td>{r.displayName}</td><td>{r.message ?? STATUS[r.status]}</td></tr>)}
      </tbody></table></div>}
    </details>
  )
}
/** 書きかけの引用符で画面を止めない */
function parse(text: string): string[][] {
  try { return parseCsv(text) } catch { return text.split(/\r?\n/).map((l) => l.split(',')) }
}
