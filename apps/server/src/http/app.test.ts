import { describe, expect, it, vi } from 'vitest'
import { createLogger } from '../logger.js'
import { createApp } from './app.js'

const make = (checkReady = async (): Promise<void> => {}) => createApp({ logger: createLogger('silent', 'test'), db: undefined as never, events: { subscribe: () => () => {}, close: async () => {} }, settings: { allowedHosts: [], enqueue: async () => {} }, checkReady })

describe('HTTP基盤', () => {
  it('liveness はDBに依存しない', async () => {
    const check = vi.fn(() => Promise.reject(new Error('db down')))
    expect((await make(check).request('/healthz')).status).toBe(200)
    expect(check).not.toHaveBeenCalled()
  })
  it('DBに接続できなければ readiness は503になり、内部情報を返さない', async () => {
    const res = await make(() => Promise.reject(new Error('password authentication failed for user "x"'))).request('/readyz')
    expect(res.status).toBe(503)
    const body = await res.text()
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'NOT_READY' } })
    expect(body).not.toContain('password')
  })
  it('未定義のパスも共通のエラー形式とリクエストIDで返す', async () => {
    const res = await make().request('/api/none', { headers: { 'x-request-id': 'req-1' } })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: expect.any(String), requestId: 'req-1' } })
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'")
  })
})
