import { expect, it } from 'vitest'
import { accountOf, escapeFilter, guidOf } from './ldap.js'

it('入力された名前から、自分のドメインのアカウント名を取り出す', () => {
  expect(['tanaka', ' tanaka ', 'tanaka@CORP.example', 'CORP\\tanaka'].map((n) => accountOf(n, 'corp.example'))).toEqual(Array(4).fill('tanaka'))
  expect(['tanaka@other.example', '', '@corp.example', 'CORP\\'].map((n) => accountOf(n, 'corp.example'))).toEqual(Array(4).fill(undefined))
})
it('検索条件に使う文字を無害にする', () => {
  expect(escapeFilter('a*)(uid=*\\\0')).toBe('a\\2a\\29\\28uid=\\2a\\5c\\00')
})
it('objectGUID を AD の表示と同じ並びにする', () => {
  expect(guidOf(Buffer.from('00112233445566778899aabbccddeeff', 'hex'))).toBe('33221100-5544-7766-8899-aabbccddeeff')
})
