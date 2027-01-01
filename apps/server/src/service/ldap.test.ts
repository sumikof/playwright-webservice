import { Client, InvalidCredentialsError } from 'ldapts'
import { afterEach, expect, it, vi } from 'vitest'
import { accountKey, accountOf, escapeFilter, guidOf, LdapDirectory } from './ldap.js'

it('入力された名前から、自分のドメインのアカウント名を取り出す', () => {
  expect(['tanaka', ' tanaka ', 'tanaka@CORP.example', 'CORP\\tanaka'].map((n) => accountOf(n, 'corp.example'))).toEqual(Array(4).fill('tanaka'))
  expect(['tanaka@other.example', '', '@corp.example', 'CORP\\', 'A\\B\\tanaka', 'ta*aka', 'ta\u00adnaka', 'ta\u200bnaka', 'tanaka\u2060', 'ta\u115fnaka'].map((n) => accountOf(n, 'corp.example'))).toEqual(Array(10).fill(undefined))
})
it('検索条件に使う文字を無害にする', () => {
  expect(escapeFilter('a*)(uid=*\\\0')).toBe('a\\2a\\29\\28uid=\\2a\\5c\\00')
})
it('objectGUID を AD の表示と同じ並びにする', () => {
  expect(guidOf(Buffer.from('00112233445566778899aabbccddeeff', 'hex'))).toBe('33221100-5544-7766-8899-aabbccddeeff')
})

it('ADが同じ人とみなす書き方を、1つの単位にまとめる', () => {
  expect(new Set(['Tanaka', 'ｔａｎａｋａ', 'tánaka'].map(accountKey))).toEqual(new Set(['tanaka']))
})

afterEach(() => { vi.restoreAllMocks() })
it('ほかの人の userPrincipalName が先に認証されても、見つけた本人のパスワードでなければ入れない', async () => {
  const users = [{ sam: 'yamada2', upn: 'yamada@corp.example', password: 'other', guid: 1 }, { sam: 'yamada', upn: 'yamada.taro@corp.example', password: 'own', guid: 2 }]
  // ADは、明示された userPrincipalName を、アカウント名から作る名前より先に見る
  vi.spyOn(Client.prototype, 'bind').mockImplementation(async (name, password) => {
    const u = users.find((x) => x.upn === name) ?? users.find((x) => `${x.sam}@corp.example` === name || `CN=${x.sam}` === name)
    if (u?.password !== password) throw new InvalidCredentialsError('data 52e')
  })
  vi.spyOn(Client.prototype, 'unbind').mockResolvedValue()
  vi.spyOn(Client.prototype, 'search').mockImplementation(async (_base, o) => {
    const sam = /sAMAccountName=([^)]*)/.exec(String(o?.filter))?.[1]
    return { searchEntries: users.filter((u) => u.sam === sam).map((u) => ({ dn: `CN=${u.sam}`, sAMAccountName: u.sam, displayName: u.sam, mail: [], objectGUID: Buffer.alloc(16, u.guid) })), searchReferences: [] }
  })
  const ad = new LdapDirectory({ urls: ['ldaps://dc.example'], domain: 'corp.example', baseDn: 'DC=corp', label: 'AD' })
  expect(await ad.authenticate('yamada', 'other')).toBeUndefined()
  expect(await ad.authenticate('yamada2', 'other')).toMatchObject({ name: 'yamada2' })
})
it('試した回数を別に数える書き方は、ADが同じ人とみなしても受けない', async () => {
  const search = vi.spyOn(Client.prototype, 'search').mockResolvedValue({ searchEntries: [{ dn: 'CN=gross', sAMAccountName: 'gross', objectGUID: Buffer.alloc(16, 1) }], searchReferences: [] })
  const bind = vi.spyOn(Client.prototype, 'bind').mockResolvedValue()
  vi.spyOn(Client.prototype, 'unbind').mockResolvedValue()
  const ad = new LdapDirectory({ urls: ['ldaps://dc.example'], domain: 'corp.example', baseDn: 'DC=corp', label: 'AD', service: { dn: 'CN=search', password: 'x' } })
  expect(await ad.authenticate('groß', 'guess')).toBeUndefined()
  expect(search).toHaveBeenCalledOnce()
  expect(bind).toHaveBeenCalledOnce()
})
