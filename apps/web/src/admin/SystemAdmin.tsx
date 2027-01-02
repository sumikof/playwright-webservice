import { type ReactNode, useCallback, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { useLoad } from '../useLoad'
import { shortTime } from '../format'
import { useMethods } from '../account/sso'
import { BulkLink, methodName, PendingPeople } from './Identities'
import { Members } from './Members'

export interface User { identities: { id: string; provider: 'ldap' | 'oidc'; subject: string; name: string | null; groups: string[]; lastLoginAt: string | null }[]; id: string; loginName: string | null; displayName: string; email: string | null; isSystemAdmin: boolean; disabledAt: string | null; version: number }
interface Project { id: string; code: string; name: string; archivedAt: string | null; version: number }

function useAction(reload: () => void): [unknown, (work: Promise<unknown>) => Promise<void>] {
  const [failure, setFailure] = useState<unknown>()
  return [failure, async (work) => {
    setFailure(undefined)
    await work.catch(setFailure)
    reload()
  }]
}

function Users(): ReactNode {
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: User[] }>('GET', '/users', { signal }), []))
  const [failure, run] = useAction(reload)
  const [resetting, setResetting] = useState<User>()
  const { data: methods } = useMethods()
  const external = methods?.ldap || methods?.oidc || data?.items.some((u) => u.identities.length > 0)
  const patch = (u: User, body: object): void => void run(api('PATCH', `/users/${u.id}`, { version: u.version, body }))
  return <>
    <PendingPeople methods={methods} users={data?.items ?? []} onChanged={reload} />
    <section aria-label="利用者">
      <h2>利用者</h2>
      <ErrorNote error={failure ?? error} />
      <table className="list">
        <thead><tr><th>名前</th><th>利用者名</th>{external && <th>社内アカウント</th>}<th>システム管理者</th><th>状態</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {data?.items.map((u) => (
            <tr key={u.id} className={u.disabledAt ? 'muted' : undefined}>
              <td>{u.displayName}</td><td>{u.loginName}</td>
              {external && <td>{u.identities.map((i) => <div key={i.id} title={i.groups.length > 0 ? `グループ: ${i.groups.join('、')}` : undefined}>{methodName(methods, i.provider)}: {i.name ?? i.subject} <small className="muted">{i.lastLoginAt ? `最後のログイン ${shortTime(i.lastLoginAt)}` : 'まだログインしていません'}</small> <button className="mini" aria-label={`${u.displayName}の${methodName(methods, i.provider)}を外す`} onClick={() => confirm(`${u.displayName} から ${methodName(methods, i.provider)} のアカウントを外しますか？ そのアカウントではすぐに使えなくなり、グループによる所属も外れます`) && void run(api('DELETE', `/users/${u.id}/identities/${i.id}`))}>外す</button></div>)}</td>}
              <td><input type="checkbox" aria-label={`${u.displayName}をシステム管理者にする`} checked={u.isSystemAdmin} onChange={(e) => patch(u, { isSystemAdmin: e.target.checked })} /></td>
              <td>{u.disabledAt ? '無効' : '有効'}</td>
              <td className="actions">
                {u.loginName && <button onClick={() => setResetting(u)}>パスワード再設定</button>}
                <button onClick={() => patch(u, { disabled: !u.disabledAt })}>{u.disabledAt ? '有効にする' : '無効にする'}</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {resetting && (
        <Form
          key={resetting.id} submit="再設定する" className="form line"
          onSubmit={async (v) => { await api('POST', `/users/${resetting.id}/password`, { body: v }); setResetting(undefined); reload() }}
        >
          {(issue) => (
            <Field label={`${resetting.displayName} の仮パスワード`} issue={issue('password')} hint="12文字以上。本人は次のログイン時に変更します">
              {(p) => <input {...p} name="password" type="password" autoComplete="new-password" autoFocus required />}
            </Field>
          )}
        </Form>
      )}
      <h3>利用者の追加</h3>
      <Form
        submit="追加する" className="form line"
        onSubmit={async ({ email, ...v }, form) => { await api('POST', '/users', { body: { ...v, ...(email && { email }) } }); form.reset(); reload() }}
      >
        {(issue) => (
          <>
            <Field label="利用者名" issue={issue('loginName')}>{(p) => <input {...p} name="loginName" autoComplete="off" required />}</Field>
            <Field label="名前" issue={issue('displayName')}>{(p) => <input {...p} name="displayName" autoComplete="off" required />}</Field>
            <Field label="メール（任意）" issue={issue('email')}>{(p) => <input {...p} name="email" type="email" autoComplete="off" />}</Field>
            <Field label="仮パスワード" issue={issue('password')} hint="12文字以上">{(p) => <input {...p} name="password" type="password" autoComplete="new-password" required />}</Field>
          </>
        )}
      </Form>
      {methods && (methods.ldap || methods.oidc) && <BulkLink methods={methods} onChanged={reload} />}
    </section>
  </>
}

function Projects({ onChanged }: { onChanged: () => void }): ReactNode {
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Project[] }>('GET', '/projects', { signal }), []))
  const changed = (): void => { reload(); onChanged() }
  const [failure, run] = useAction(changed)
  const [open, setOpen] = useState<string>()
  return (
    <section aria-label="プロジェクト">
      <h2>プロジェクト</h2>
      <ErrorNote error={failure ?? error} />
      <table className="list">
        <thead><tr><th>コード</th><th>名称</th><th>状態</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {data?.items.map((p) => (
            <tr key={p.id} className={p.archivedAt ? 'muted' : undefined}>
              <td>{p.code}</td><td>{p.name}</td><td>{p.archivedAt ? '保管' : '使用中'}</td>
              <td className="actions">
                <button aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? undefined : p.id)}>所属</button>
                <button onClick={() => void run(api('PATCH', `/projects/${p.id}`, { version: p.version, body: { archived: !p.archivedAt } }))}>{p.archivedAt ? '使用に戻す' : '保管する'}</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && <Members key={open} projectId={open} onChanged={onChanged} />}
      <h3>プロジェクトの追加</h3>
      <Form
        submit="追加する" className="form line"
        onSubmit={async ({ joinAsAdmin, ...v }, form) => { await api('POST', '/projects', { body: { ...v, joinAsAdmin: joinAsAdmin === 'on' } }); form.reset(); changed() }}
      >
        {(issue) => (
          <>
            <Field label="コード" issue={issue('code')} hint="英数字と _ -">{(p) => <input {...p} name="code" autoComplete="off" required />}</Field>
            <Field label="名称" issue={issue('name')}>{(p) => <input {...p} name="name" autoComplete="off" required />}</Field>
            <label className="check"><input type="checkbox" name="joinAsAdmin" defaultChecked />自分をプロジェクト管理者にする</label>
            <p className="muted">画像と Trace は、14日で消えます。日数は、作った後に「環境・設定」で変えられます。結果と判定は消えません。</p>
          </>
        )}
      </Form>
    </section>
  )
}

export function SystemAdmin({ onChanged }: { onChanged: () => void }): ReactNode {
  return <main className="page"><h1>システム管理</h1><p><a className="button" href="#system/audit">システム全体の監査ログを見る</a></p><Projects onChanged={onChanged} /><Users /></main>
}
