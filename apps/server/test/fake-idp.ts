import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import Provider from 'oidc-provider'

/** 実物の OIDC サーバー。sub ごとに返す内容を決められる */
export async function startIdp(redirectUri: string) {
  const people = new Map<string, Record<string, unknown>>()
  const server = createServer()
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const issuer = `http://localhost:${(server.address() as AddressInfo).port}`
  const provider = new Provider(issuer, {
    clients: [{ client_id: 'pws', client_secret: 'test-only', redirect_uris: [redirectUri] }],
    claims: { openid: ['sub'], email: ['email'], profile: ['name', 'preferred_username', 'groups'] }, features: { devInteractions: { enabled: true } },
    findAccount: (_, id) => ({ accountId: id, claims: () => ({ sub: id, ...people.get(id) }) }),
  })
  const handler = provider.callback()
  server.on('request', (req, res) => void handler(req, res))
  /** 認証画面を人の代わりに進め、本システムへ戻るURLを返す */
  const pass = async (start: string, sub: string): Promise<string> => {
    const jar = new Map<string, string>()
    let [url, form] = [start, undefined as URLSearchParams | undefined]
    for (let i = 0; i < 15; i++) {
      const res = await fetch(url, { redirect: 'manual', headers: { cookie: [...jar].map((c) => c.join('=')).join('; ') }, ...(form && { method: 'POST', body: form }) })
      for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0]!.split('='); jar.set(k!, v!) }
      form = undefined
      const location = res.headers.get('location')
      if (location?.startsWith(redirectUri)) return location
      if (location) { url = new URL(location, url).href; continue }
      const html = await res.text()
      const prompt = /name="prompt" value="([^"]+)"/.exec(html)?.[1]
      url = new URL(/action="([^"]+)"/.exec(html)![1]!, url).href
      form = new URLSearchParams(prompt === 'login' ? { prompt, login: sub, password: 'x' } : { prompt: prompt! })
    }
    throw new Error('too many redirects')
  }
  return { issuer, people, pass, close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections() }) }
}
