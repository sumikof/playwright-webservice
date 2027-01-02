import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type FakeEngine, startFakeEngine } from '../../test/fake-engine.js'
import { isAllowedUrl, PlaywrightApiClient } from './client.js'

let engine: FakeEngine
beforeAll(async () => { engine = await startFakeEngine() })
beforeEach(() => { engine.hooks.handle = undefined })
afterAll(() => engine.close())
const client = (): PlaywrightApiClient => new PlaywrightApiClient({ baseUrl: `${engine.url}/`, token: 'tok' })
const reply = (status: number, body: unknown) => {
  engine.hooks.handle = (_r, res) => { res.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body)); return true }
}

describe('送信結果の判別', () => {
  it('受付されたら実行IDを返し、トークンと要求IDを送る', async () => {
    reply(202, { runId: 'R1', status: 'queued' })
    expect(await client().submit('login', { a: '1' }, 'req-1')).toEqual({ outcome: 'accepted', runId: 'R1' })
    expect(engine.received.at(-1)).toMatchObject({ path: '/scenarios/login/runs', body: { a: '1' }, headers: { authorization: 'Bearer tok', 'x-client-request-id': 'req-1' } })
  })
  it.each([
    [503, { error: { message: 'Queue is full' } }, 'notAccepted'],
    [503, 'upstream connect error or disconnect/reset before headers', 'unknown'],
    [400, { error: { message: '[]' } }, 'rejected'],
    [404, {}, 'rejected'],
    [401, {}, 'rejected'],
    [500, {}, 'unknown'],
    [502, '<html>', 'unknown'],
    [302, {}, 'unknown'],
    [202, '壊れた応答', 'unknown'],
    [202, { runId: '../../etc' }, 'unknown'],
  ])('HTTP %i %j は %s', async (status, body, outcome) => {
    reply(status, body)
    expect((await client().submit('login', {}, 'x')).outcome).toBe(outcome)
  })
  it('接続できないときは未送信、送信後に切れたら不明とする', async () => {
    expect((await new PlaywrightApiClient({ baseUrl: 'http://127.0.0.1:59999' }).submit('login', {}, 'x')).outcome).toBe('notAccepted')
    engine.hooks.handle = (_r, res) => { res.destroy(); return true }
    expect((await client().submit('login', {}, 'x')).outcome).toBe('unknown')
  })
  it('接続先のエラー本文に入力値が含まれていても、理由に載せない', async () => {
    reply(400, { error: { message: 'himitsu is invalid' } })
    expect(JSON.stringify(await client().submit('login', { email: 'himitsu' }, 'x'))).not.toContain('himitsu')
  })
})

describe('照会', () => {
  it('実行が見つからないことと、通信の失敗を区別する', async () => {
    expect(await client().getRun('login', 'R1')).toEqual({ found: false })
    reply(500, {})
    await expect(client().getRun('login', 'R1')).rejects.toThrow('HTTP 500')
    reply(200, 'x')
    await expect(client().health()).rejects.toThrow('JSON')
  })
  it('大きすぎる応答は途中で打ち切る', async () => {
    reply(200, 'x'.repeat(11 * 1024 * 1024))
    await expect(client().getRun('login', 'R1')).rejects.toThrow('大きすぎます')
  })
  it('接続先が別の場所へ転送しても従わない', async () => {
    engine.hooks.handle = (_r, res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/health' }).end(); return true }
    await expect(client().health()).rejects.toThrow('HTTP 302')
  })
})

describe('接続先の許可', () => {
  it.each([
    ['http://api.example.internal:3000', ['api.example.internal'], true],
    ['http://api.example.internal:3000', ['api.example.internal:3000'], true],
    ['http://api.example.internal:3001', ['api.example.internal:3000'], false],
    ['https://a.example.internal', ['a.example.internal:443'], true],
    ['http://x.example.internal', ['*.example.internal'], true],
    ['http://example.internal', ['*.example.internal'], false],
    ['http://evil-example.internal', ['*.example.internal'], false],
    ['http://169.254.169.254', ['api.example.internal'], false],
    ['http://api@evil.example', ['evil.example'], false],
    ['file:///etc/passwd', [''], false],
    ['http://api.example.internal?x=1', ['api.example.internal'], false],
    ['だめ', ['だめ'], false],
    ['http://api.example.internal', [], false],
  ])('%s を %j で判定すると %s', (url, allowed, expected) => {
    expect(isAllowedUrl(url, allowed)).toBe(expected)
  })
})
