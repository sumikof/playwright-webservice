import { PROJECT_ROLES, type ProjectRole, ROLE_NAMES } from '@pws/shared'
import { type ReactNode, useCallback, useState } from 'react'
import { useMethods } from '../account/sso'
import { api } from '../api'
import { ErrorNote, Field, Form } from '../form'
import { useLoad } from '../useLoad'
import { methodName } from './Identities'

interface Mapping { id: string; issuer: string; externalGroup: string; role: ProjectRole }

/** 社内のグループに入っている人を、そのまま所属させる */
export function GroupMappings({ projectId, onChanged }: { projectId: string; onChanged: () => void }): ReactNode {
  const path = `/projects/${projectId}/group-mappings`
  const { data: methods } = useMethods()
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Mapping[] }>('GET', path, { signal }), [path]))
  const [failure, setFailure] = useState<unknown>()
  const providers = (['ldap', 'oidc'] as const).filter((p) => methods?.[p])
  if (providers.length === 0 && !data?.items.length) return null
  const changed = (): void => { reload(); onChanged() }
  return (
    <section aria-label="グループによる所属">
      <h3>グループによる所属</h3>
      <p className="muted">社内のグループに入っている人は、ログインすると、ここで決めた役割で所属します。複数のグループに当たるときは、強い役割になります。社内側でグループを変えたときは、その人の次のログインで反映します。</p>
      <ErrorNote error={failure ?? error} />
      <table className="list">
        <thead><tr><th>グループ</th><th>認証の方法</th><th>役割</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {data?.items.map((m) => (
            <tr key={m.id}><td>{m.externalGroup}</td><td>{methodName(methods, m.issuer.startsWith('ldap:') ? 'ldap' : 'oidc')}</td><td>{ROLE_NAMES[m.role]}</td>
              <td className="actions"><button aria-label={`${m.externalGroup}の対応を外す`} onClick={() => { if (confirm(`グループ「${m.externalGroup}」の対応を外しますか？ このグループだけで所属している人は、すぐに使えなくなります`)) { setFailure(undefined); api('DELETE', `${path}/${m.id}`).then(changed, setFailure) } }}>外す</button></td></tr>
          ))}
          {data?.items.length === 0 && <tr><td colSpan={4} className="muted">まだありません</td></tr>}
        </tbody>
      </table>
      {providers.length > 0 && (
        <Form className="form line" submit="対応を加える" onSubmit={async (v, form) => { await api('POST', path, { body: v }); form.reset(); changed() }}>
          {(issue) => <>
            {providers.length > 1 ? <Field label="認証の方法">{(p) => <select {...p} name="provider">{providers.map((x) => <option key={x} value={x}>{methods![x]}</option>)}</select>}</Field> : <input type="hidden" name="provider" value={providers[0]} />}
            <Field label="グループの名前" issue={issue('externalGroup')} hint={providers.includes('ldap') ? 'AD では、グループのログオン名（sAMAccountName）' : 'IdP が返すグループの値'}>{(p) => <input {...p} name="externalGroup" autoComplete="off" required />}</Field>
            <Field label="グループの役割">{(p) => <select {...p} name="role" defaultValue="executor">{PROJECT_ROLES.map((r) => <option key={r} value={r}>{ROLE_NAMES[r]}</option>)}</select>}</Field>
          </>}
        </Form>
      )}
    </section>
  )
}
