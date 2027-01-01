import { type ReactNode, useState } from 'react'
import { api, type Me } from '../api'
import { ErrorNote } from '../form'
import { canLeave } from '../leave'
import { leaveFor, useMethods } from './sso'

/** 自分のアカウントの操作 */
export function AccountMenu({ me, onPassword, onLogout }: { me: Me; onPassword: () => void; onLogout: () => void }): ReactNode {
  const { data } = useMethods()
  const [failure, setFailure] = useState<unknown>()
  const linked = me.identities.some((i) => i.provider === 'oidc')
  const link = async (): Promise<void> => {
    if (!canLeave()) return
    try {
      leaveFor((await api<{ url: string }>('POST', '/auth/oidc/link')).url)
    } catch (err) {
      setFailure(err)
    }
  }
  return <>
    {me.identities.filter((i) => i.provider !== 'local').map((i) => <p key={`${i.provider}/${i.name}`} className="muted">{(i.provider === 'ldap' ? data?.ldap : data?.oidc) ?? i.provider}: {i.name ?? '結び付け済み'}</p>)}
    {data?.oidc && !linked && <button onClick={() => void link()}>{data.oidc} のアカウントを加える</button>}
    <ErrorNote error={failure} />
    {me.provider === 'local' && <button onClick={onPassword}>パスワードの変更</button>}
    <button onClick={onLogout}>ログアウト</button>
  </>
}
