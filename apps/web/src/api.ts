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
  projects: { id: string; code: string; name: string; role: ProjectRole }[]
  preferences: Record<string, unknown>
}

let csrf = ''
let onSignedOut = (): void => {}
export const setCsrf = (token: string): void => { csrf = token }
export const onSessionLost = (handler: () => void): void => { onSignedOut = handler }

interface Options {
  body?: unknown
  version?: number
  headers?: Record<string, string>
  signal?: AbortSignal
  /** 画面を閉じても送信を続ける */
  keepalive?: boolean
}

export async function api<T = void>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, o: Options = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      headers: {
        ...(method !== 'GET' && { 'x-csrf-token': csrf }),
        ...(o.body !== undefined && { 'content-type': 'application/json' }),
        ...(o.version !== undefined && { 'if-match': `"${o.version}"` }),
        ...o.headers,
      },
      ...(o.body !== undefined && { body: JSON.stringify(o.body) }),
      ...(o.signal && { signal: o.signal }),
      ...(o.keepalive && { keepalive: true }),
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    throw new ApiError(0, 'NETWORK', 'サーバーに接続できません。入力した内容は画面に残っています')
  }
  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T
  const e = ((await res.json().catch(() => ({}))) as { error?: { code: string; message: string; requestId: string; issues?: Issue[]; current?: unknown } }).error
  if (res.status === 401 && path !== '/auth/login') onSignedOut()
  throw new ApiError(res.status, e?.code ?? 'UNKNOWN', e?.message ?? '処理に失敗しました', e?.requestId, e?.issues, e?.current)
}

export const messageOf = (err: unknown): string => (err instanceof ApiError ? err.message : '画面の処理に失敗しました。読み込み直してください')
