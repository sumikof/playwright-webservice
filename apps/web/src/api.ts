import type { ProjectRole } from '@pws/shared'

export interface Issue {
  path: string
  message: string
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly requestId?: string, readonly issues: Issue[] = [], readonly current?: unknown) {
    super(message)
  }
}

export interface Me {
  id: string
  displayName: string
  isSystemAdmin: boolean
  csrfToken: string
  mustChangePassword: boolean
  /** 今回のログインの方法 */
  provider: 'local' | 'ldap' | 'oidc'
  identities: { provider: 'local' | 'ldap' | 'oidc'; name: string | null }[]
  projects: { id: string; code: string; name: string; role: ProjectRole }[]
  preferences: Record<string, unknown>
}

let csrf = ''
let onSignedOut = (): void => {}
export const setCsrf = (token: string): void => { csrf = token }
export const onSessionLost = (handler: () => void): void => { onSignedOut = handler }

interface Options {
  body?: unknown
  /** JSON でない本文 */
  file?: Blob
  version?: number
  headers?: Record<string, string>
  signal?: AbortSignal
  /** 画面を閉じても送信を続ける */
  keepalive?: boolean
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
async function send(method: Method, path: string, o: Options): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      headers: {
        ...(method !== 'GET' && { 'x-csrf-token': csrf }),
        ...(o.body !== undefined && { 'content-type': 'application/json' }),
        ...(o.file && { 'content-type': o.file.type }),
        ...(o.version !== undefined && { 'if-match': `"${o.version}"` }),
        ...o.headers,
      },
      ...(o.body !== undefined && { body: JSON.stringify(o.body) }),
      ...(o.file && { body: o.file }),
      ...(o.signal && { signal: o.signal }),
      ...(o.keepalive && { keepalive: true }),
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    throw new ApiError(0, 'NETWORK', 'サーバーに接続できません。入力した内容は画面に残っています')
  }
  if (res.ok) return res
  const e = ((await res.json().catch(() => ({}))) as { error?: { code: string; message: string; requestId: string; issues?: Issue[]; current?: unknown } }).error
  if (res.status === 401 && path !== '/auth/login') onSignedOut()
  throw new ApiError(res.status, e?.code ?? 'UNKNOWN', e?.message ?? '処理に失敗しました', e?.requestId, e?.issues, e?.current)
}

export async function api<T = void>(method: Method, path: string, o: Options = {}): Promise<T> {
  const res = await send(method, path, o)
  return (res.status === 204 ? undefined : await res.json()) as T
}

/** ファイルを受け取って保存する。できなかった理由を画面に出せるよう、リンクにしない */
export async function download(path: string, body?: unknown): Promise<string> {
  const res = await send(body === undefined ? 'GET' : 'POST', path, { body })
  const name = decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'download')
  const url = URL.createObjectURL(await res.blob())
  Object.assign(document.createElement('a'), { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return name
}

export const messageOf = (err: unknown): string => (err instanceof ApiError ? err.message : '画面の処理に失敗しました。読み込み直してください')
