import assert from 'node:assert/strict'
import { LdapDirectory, type LdapOptions } from '../src/service/ldap.js'

/**
 * 製品の LDAP の処理を、実物のサーバーで確かめる。社内の AD でも使える。
 * 必要な環境変数: LDAP_URL、LDAP_DOMAIN、LDAP_BASE_DN、TEST_USER、TEST_PASSWORD。
 * 任意: LDAP_BIND_DN、LDAP_BIND_PASSWORD。社内CAは NODE_EXTRA_CA_CERTS で渡す。
 * 誤ったパスワードも1回試すため、試験用のアカウントを使うこと。
 */
const env = (name: string): string => process.env[name] ?? assert.fail(`${name} is required`)
const options: LdapOptions = { urls: env('LDAP_URL').split(','), domain: env('LDAP_DOMAIN'), baseDn: env('LDAP_BASE_DN'), label: 'AD' }
const [user, password] = [env('TEST_USER'), env('TEST_PASSWORD')]
const ways: [string, LdapOptions][] = [['本人の権限で検索', options]]
if (process.env.LDAP_BIND_DN) ways.push(['検索用アカウント', { ...options, service: { dn: process.env.LDAP_BIND_DN, password: env('LDAP_BIND_PASSWORD') } }])
for (const [name, o] of ways) {
  const ad = new LdapDirectory(o)
  const who = await ad.authenticate(user, password)
  assert.ok(who, `${name}: ログインできません`)
  assert.match(who.subject, /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/)
  console.log('OK ', name, JSON.stringify(who))
  assert.equal(await ad.authenticate(user, `${password}x`), undefined)
  assert.equal(await ad.authenticate(user, ''), undefined)
  assert.equal(await ad.authenticate('no*such)user', password), undefined)
  console.log('OK ', name, '誤ったパスワード・空のパスワード・いない利用者を拒否')
  await assert.rejects(new LdapDirectory({ ...o, urls: ['ldaps://127.0.0.1:1'] }).authenticate(user, password))
  assert.ok(await new LdapDirectory({ ...o, urls: ['ldaps://127.0.0.1:1', ...o.urls] }).authenticate(user, password))
  console.log('OK ', name, 'つながらないときは次のサーバーを試し、全てだめなら誤りと区別する')
}
if (ways.length > 1) {
  await assert.rejects(new LdapDirectory({ ...ways[1]![1], service: { dn: process.env.LDAP_BIND_DN!, password: 'wrong' } }).authenticate(user, password), /search account/)
  console.log('OK  検索用アカウントの誤りを、本人の誤りとして扱わない')
}
