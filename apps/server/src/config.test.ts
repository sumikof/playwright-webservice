import { expect, it } from 'vitest'
import { loadConfig } from './config.js'

it('既定値を補い、数値を変換する', () => {
  expect(loadConfig({ DATABASE_URL: 'postgres://u:p@h/db', PORT: '9000' })).toMatchObject({ PORT: 9000, LOG_LEVEL: 'info' })
})
it('不正な設定のエラーに値を含めない', () => {
  expect(() => loadConfig({ DATABASE_URL: 'mysql://u:hunter2@h/db' })).toThrow(/DATABASE_URL/)
  expect(() => loadConfig({ DATABASE_URL: 'mysql://u:hunter2@h/db' })).not.toThrow(/hunter2/)
})

const base = { DATABASE_URL: 'postgres://u:p@h/db' }
it('認証の設定の不足と、暗号化しない接続を拒む', () => {
  expect(() => loadConfig({ ...base, LDAP_URL: 'ldaps://dc1' })).toThrow(/LDAP_DOMAIN/)
  expect(() => loadConfig({ ...base, LDAP_URL: 'http://dc1', LDAP_DOMAIN: 'a', LDAP_BASE_DN: 'b' })).toThrow(/LDAP_URL/)
  expect(() => loadConfig({ ...base, OIDC_ISSUER: 'http://idp.example', OIDC_CLIENT_ID: 'a', OIDC_CLIENT_SECRET: 'b', PUBLIC_URL: 'https://x' })).toThrow(/OIDC_ISSUER/)
  expect(() => loadConfig({ ...base, OIDC_ISSUER: 'https://idp.example' })).toThrow(/OIDC_CLIENT_SECRET/)
  expect(() => loadConfig({ ...base, AUTH_LOCAL: 'off' })).toThrow(/AUTH_LOCAL/)
  expect(loadConfig({ ...base, LDAP_URL: '', OIDC_ISSUER: '', PUBLIC_URL: '' })).toMatchObject({ AUTH_LOCAL: 'all', AUTH_UNKNOWN_USER: 'reject', LDAP_URL: [] })
})
