import { describe, expect, it } from 'vitest'
import { SecretBox } from './secret-box.js'

const key = (n: number): string => Buffer.alloc(32, n).toString('base64')

describe('秘密値の暗号化', () => {
  it('復号で元に戻り、同じ値でも暗号文は毎回変わる', () => {
    const box = SecretBox.parse(`k1:${key(1)}`)
    const [a, b] = [box.seal('秘密🔑', 'p:1'), box.seal('秘密🔑', 'p:1')]
    expect(box.open(a, 'p:1')).toBe('秘密🔑')
    expect(a.ciphertext).not.toBe(b.ciphertext)
  })
  it('別の行へ付け替えた暗号文や、改ざんした暗号文は復号しない', () => {
    const box = SecretBox.parse(`k1:${key(1)}`)
    const a = box.seal('x', 'p:1')
    expect(() => box.open(a, 'p:2')).toThrow()
    const raw = Buffer.from(a.ciphertext, 'base64')
    raw[raw.length - 1]! ^= 1
    expect(() => box.open({ ...a, ciphertext: raw.toString('base64') }, 'p:1')).toThrow()
  })
  it('鍵の切替後も、古い鍵が残っていれば読める', () => {
    const old = SecretBox.parse(`k1:${key(1)}`).seal('x', 'c')
    const rotated = SecretBox.parse(`k2:${key(2)},k1:${key(1)}`)
    expect(rotated.open(old, 'c')).toBe('x')
    expect(rotated.seal('y', 'c').keyId).toBe('k2')
    expect(() => SecretBox.parse(`k2:${key(2)}`).open(old, 'c')).toThrow('k1')
  })
  it.each(['', 'k1', 'k1:短い', `k1:${Buffer.alloc(16).toString('base64')}`])('不正な鍵 %s は起動時に拒否する', (v) => {
    expect(() => SecretBox.parse(v)).toThrow()
  })
})
