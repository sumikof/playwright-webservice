import { type ReactNode, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { leaveFor, type SsoResult, useMethods } from './sso'

const LAST = 'pws.loginMethod'

/** パスワードは、選んだ方法の認証先だけに送る */
export function Login({ expired, sso, onDone }: { expired: boolean; sso: SsoResult | undefined; onDone: () => Promise<void> }): ReactNode {
  const { data: methods, error, reload } = useMethods()
  const [chosen, setChosen] = useState(() => localStorage.getItem(LAST))
  if (!methods) return <main className="gate"><h1>テスト管理</h1>{error ? <><ErrorNote error={error} /><button onClick={reload}>もう一度読み込む</button></> : <p className="muted">読み込んでいます…</p>}</main>
  const options = [...(methods.ldap ? [['ldap', methods.ldap] as const] : []), ...(methods.local === 'off' ? [] : [['local', methods.local === 'admin' ? 'このシステムのアカウント（システム管理者だけ）' : 'このシステムのアカウント'] as const])]
  const method = options.find(([k]) => k === chosen)?.[0] ?? options[0]?.[0]
  return (
    <main className="gate">
      <h1>テスト管理</h1>
      {expired && <p role="status">ログインの有効期限が切れました。もう一度ログインしてください</p>}
      {sso && <p className={sso.ok ? undefined : 'error-note'} role={sso.ok ? 'status' : 'alert'}>{sso.message}</p>}
      {methods.oidc && <button className={`sso ${method ? '' : 'primary'}`} autoFocus={!method} onClick={() => leaveFor('/api/v1/auth/oidc/start')}>{methods.oidc} で入る</button>}
      {methods.oidc && method && <p className="or muted">または</p>}
      {method && (
        <Form key={method} submit="ログイン" onSubmit={async (v) => { await api('POST', '/auth/login', { body: { ...v, method } }); localStorage.setItem(LAST, method); await onDone() }}>
          {() => (
            <>
              {options.length > 1 && (
                <div className="methods" role="radiogroup" aria-label="ログインの方法">
                  {options.map(([k, name]) => <label key={k}><input type="radio" checked={k === method} onChange={() => setChosen(k)} />{name}</label>)}
                </div>
              )}
              <Field label="利用者名" {...(method === 'ldap' && { hint: 'PCにログインするときの名前' })}>{(p) => <input {...p} name="loginName" autoComplete="username" autoFocus required />}</Field>
              <Field label="パスワード">{(p) => <input {...p} name="password" type="password" autoComplete="current-password" required />}</Field>
            </>
          )}
        </Form>
      )}
    </main>
  )
}
/** forced: 管理者が設定した最初のパスワードのまま使わせない */
export function ChangePassword({ forced, onDone }: { forced: boolean; onDone: () => Promise<void> }): ReactNode {
  return (
    <main className="gate">
      <h1>パスワードの変更</h1>
      {forced && <p role="status">最初に、自分だけが知るパスワードへ変更してください</p>}
      <Form
        submit="変更する"
        onSubmit={async ({ current, next }) => { await api('POST', '/auth/password', { body: { current, next } }); await onDone() }}
      >
        {(issue) => (
          <>
            <Field label="現在のパスワード" issue={issue('current')}>{(p) => <input {...p} name="current" type="password" autoComplete="current-password" autoFocus required />}</Field>
            <Field label="新しいパスワード" issue={issue('next')} hint="12文字以上">{(p) => <input {...p} name="next" type="password" autoComplete="new-password" required />}</Field>
          </>
        )}
      </Form>
      {!forced && <button onClick={() => void onDone()}>やめる</button>}
    </main>
  )
}
