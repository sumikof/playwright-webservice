import { useCallback } from 'react'
import { api } from '../api'
import { type Loaded, useLoad } from '../useLoad'

/** ldap と oidc は、画面に出す名前。使わない方法は null */
export interface Methods { local: 'all' | 'admin' | 'off'; ldap: string | null; oidc: string | null }
export const useMethods = (): Loaded<Methods> => useLoad(useCallback((signal: AbortSignal) => api<Methods>('GET', '/auth/methods', { signal }), []))

const RETURN = 'pws.returnTo'
/** 認証画面へ移る。戻ったときに、開いていた画面を開き直す */
export function leaveFor(url: string): void {
  sessionStorage.setItem(RETURN, location.hash)
  location.href = url
}

const MESSAGES: Record<string, string> = {
  linked: 'アカウントを加えました。次からは、どちらの方法でもログインできます',
  unlinked: '認証はできましたが、このシステムの利用者として登録されていません。管理者に連絡してください。管理者の画面には、あなたの名前が表示されています',
  disabled: 'このアカウントは使えません。管理者に連絡してください',
  conflict: 'そのアカウントは加えられません。別の利用者に結び付いているか、同じ認証先の別のアカウントがすでに結び付いています',
  expired: '時間がたったため、ログインを完了できませんでした。もう一度試してください',
  failed: 'ログインできませんでした。もう一度試してください',
  unavailable: '認証サーバーに接続できません。しばらくしてから、もう一度試してください',
}
export interface SsoResult { ok: boolean; message: string }

/** 認証画面から戻ったときの結果を1回だけ受け取り、URLを元に戻す */
function take(): SsoResult | undefined {
  const code = new URLSearchParams(location.search).get('login')
  if (code === null) return undefined
  history.replaceState(null, '', `/${sessionStorage.getItem(RETURN) ?? ''}`)
  sessionStorage.removeItem(RETURN)
  return code === 'ok' ? undefined : { ok: code === 'linked', message: MESSAGES[code] ?? MESSAGES.failed! }
}
export const ssoResult = take()
