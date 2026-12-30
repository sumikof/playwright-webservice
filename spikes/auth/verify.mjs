// AD互換サーバ(Samba AD DC)とOIDC IdPで、同一内部ユーザーへの対応付けを検証する。手順は ../README.md
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Client, InvalidCredentialsError } from 'ldapts'
import Provider from 'oidc-provider'
import * as oidc from 'openid-client'
import { hash, verify } from '@node-rs/argon2'
import pg from 'pg'

const ca = readFileSync(process.env.LDAP_CA)
const base = 'DC=corp,DC=example'
const ok = (m) => console.log('OK  ', m)

/** objectGUID(16バイト)をADの表示形式にする。先頭3フィールドはリトルエンディアン */
const guid = (b) => { const h = (s, e, r) => { const x = Buffer.from(b.subarray(s, e)); return (r ? x.reverse() : x).toString('hex') }; return [h(0, 4, true), h(4, 6, true), h(6, 8, true), h(8, 10), h(10, 16)].join('-') }
const escape = (s) => s.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

async function ldapLogin(name, password, { url = 'ldaps://localhost:636', startTls = false, trust = true } = {}) {
  if (!password) throw new Error('empty password') // 空パスワードのbindは匿名認証として成功しうる
  const tlsOptions = trust ? { ca: [ca] } : {}
  const client = new Client({ url, ...(startTls ? {} : { tlsOptions }), timeout: 5000, connectTimeout: 5000 })
  try {
    if (startTls) await client.startTLS(tlsOptions)
    await client.bind(`${name}@corp.example`, password)
    const { searchEntries } = await client.search(base, { filter: `(sAMAccountName=${escape(name)})`, attributes: ['objectGUID', 'displayName', 'mail'], explicitBufferAttributes: ['objectGUID'] })
    const e = searchEntries[0]
    const { searchEntries: groups } = await client.search(base, { filter: `(member:1.2.840.113556.1.4.1941:=${escape(e.dn)})`, attributes: ['cn'] })
    return { subject: guid(e.objectGUID), mail: e.mail, groups: groups.map((g) => g.cn).sort() }
  } finally { await client.unbind().catch(() => {}) }
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect()
await db.query('create temp table u(id uuid primary key, email text); create temp table ident(user_id uuid references u, issuer text, subject text, unique(issuer, subject))')
const AD = 'ldap:corp.example'
async function resolve(issuer, subject, email) {
  const hit = await db.query('select user_id from ident where issuer=$1 and subject=$2', [issuer, subject])
  if (hit.rowCount) return hit.rows[0].user_id
  const id = randomUUID() // メールが一致しても自動統合しない
  await db.query('insert into u values ($1,$2)', [id, email]); await db.query('insert into ident values ($1,$2,$3)', [id, issuer, subject]); return id
}

const t = await ldapLogin('tanaka', 'User-Passw0rd1')
assert.match(t.subject, /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/); ok(`LDAPS+社内CAでbind。objectGUID=${t.subject}`)
assert.deepEqual(t.groups, ['qa-all', 'qa-designers']); ok('入れ子グループ(qa-designers ⊂ qa-all)を解決')
assert.equal((await ldapLogin('tanaka', 'User-Passw0rd1', { url: 'ldap://localhost:389', startTls: true })).subject, t.subject); ok('StartTLSでも同じobjectGUID')
await assert.rejects(ldapLogin('tanaka', 'wrong'), InvalidCredentialsError); ok('誤パスワードを拒否')
await assert.rejects(ldapLogin('tanaka', 'User-Passw0rd1', { trust: false }), (e) => /certificate|self.signed|issuer/i.test(e.message)); ok('CA未登録なら接続を拒否')
await assert.rejects(ldapLogin('tanaka', '')); ok('空パスワードをbind前に拒否')

const provider = new Provider('http://localhost:4600', {
  clients: [{ client_id: 'pws', client_secret: 'spike-only', redirect_uris: ['http://localhost:4601/cb'] }],
  claims: { openid: ['sub'], email: ['email'] }, conformIdTokenClaims: false, features: { devInteractions: { enabled: true } },
  findAccount: (_, id) => ({ accountId: id, claims: () => ({ sub: id, email: 'tanaka@corp.example' }) }),
})
const server = provider.listen(4600)
const config = await oidc.discovery(new URL('http://localhost:4600'), 'pws', 'spike-only', undefined, { execute: [oidc.allowInsecureRequests] })
async function oidcLogin(login) {
  const verifier = oidc.randomPKCECodeVerifier(); const state = oidc.randomState(); const nonce = oidc.randomNonce()
  let url = oidc.buildAuthorizationUrl(config, { redirect_uri: 'http://localhost:4601/cb', scope: 'openid email', code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256', state, nonce }).href
  const jar = new Map(); let body
  for (let i = 0; i < 15; i++) {
    const res = await fetch(url, { redirect: 'manual', headers: { cookie: [...jar].map((c) => c.join('=')).join('; '), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, ...(body ? { method: 'POST', body } : {}) })
    for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); jar.set(k, v) }
    body = undefined
    const loc = res.headers.get('location')
    if (loc?.startsWith('http://localhost:4601/cb')) { const tk = await oidc.authorizationCodeGrant(config, new URL(loc), { pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce }); return { claims: tk.claims(), callback: loc, verifier } }
    if (loc) { url = new URL(loc, url).href; continue }
    const html = await res.text(); const action = /action="([^"]+)"/.exec(html)?.[1]; const prompt = /name="prompt" value="([^"]+)"/.exec(html)?.[1]
    if (!action) throw new Error(html.slice(0, 300))
    url = new URL(action, url).href; body = new URLSearchParams(prompt === 'login' ? { prompt, login, password: 'x' } : { prompt })
  }
  throw new Error('too many redirects')
}
const o = await oidcLogin('oidc-sub-001'); assert.equal(o.claims.iss, 'http://localhost:4600'); assert.equal(o.claims.sub, 'oidc-sub-001'); ok('OIDC 認可コード+PKCE+state+nonce でログイン')
await assert.rejects(oidc.authorizationCodeGrant(config, new URL(o.callback), { pkceCodeVerifier: o.verifier, expectedState: 'tampered' })); ok('state不一致を拒否')

const viaLdap = await resolve(AD, t.subject, t.mail)
// 管理者による明示的な紐付け(移行マッピング)を行う前は、メールが同じでも別ユーザー
const other = await resolve(o.claims.iss, 'oidc-sub-999', 'tanaka@corp.example'); assert.notEqual(other, viaLdap); ok('メール一致だけでは統合しない')
await db.query('insert into ident values ($1,$2,$3)', [viaLdap, o.claims.iss, o.claims.sub])
assert.equal(await resolve(o.claims.iss, o.claims.sub), viaLdap); ok('明示的な紐付け後、OIDCログインがLDAPと同じ内部UUIDになる')
assert.equal(await resolve(AD, t.subject), viaLdap); ok('LDAPも併用できる')

const t0 = performance.now(); const h = await hash('Passw0rd', { memoryCost: 19456, timeCost: 2, parallelism: 1 }); const ms = performance.now() - t0
assert.ok(h.startsWith('$argon2id$') && await verify(h, 'Passw0rd') && !(await verify(h, 'x'))); ok(`Argon2id (OWASP推奨 19MiB/t=2) ${ms.toFixed(0)}ms`)
server.close(); await db.end(); process.exit(0)
