import { randomUUID } from 'node:crypto'

/** 性能の測定で使う、API の呼出し */
export interface Session { cookie: string; csrf: string }
export interface Load { base: string; spec: string; all: string[]; /** この処理が受け持つ最初の人 */ first: number; sessions: Session[] }
export interface Times { save: number[]; states: number[]; open: number[] }

export const login = async (base: string): Promise<Session> => {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ loginName: 'tester', password: 'e2e password 123' }) })
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!
  const { csrfToken } = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as { csrfToken: string }
  return { cookie, csrf: csrfToken }
}
export const caller = (base: string, { cookie, csrf }: Session) => async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: { cookie, origin: base, 'x-csrf-token': csrf, 'idempotency-key': randomUUID(), ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) })
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${await r.text()}`)
  return await r.json() as T
}
export const timed = async (work: () => Promise<unknown>): Promise<number> => { const t = performance.now(); await work(); return performance.now() - t }
