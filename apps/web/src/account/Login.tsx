import type { ReactNode } from 'react'
import { api } from '../api'
import { Field, Form } from '../form'

export function Login({ expired, onDone }: { expired: boolean; onDone: () => Promise<void> }): ReactNode {
  return (
    <main className="gate">
      <h1>テスト管理</h1>
      {expired && <p role="status">ログインの有効期限が切れました。もう一度ログインしてください</p>}
      <Form submit="ログイン" onSubmit={async (v) => { await api('POST', '/auth/login', { body: v }); await onDone() }}>
        {() => (
          <>
            <Field label="利用者名">{(p) => <input {...p} name="loginName" autoComplete="username" autoFocus required />}</Field>
            <Field label="パスワード">{(p) => <input {...p} name="password" type="password" autoComplete="current-password" required />}</Field>
          </>
        )}
      </Form>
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
