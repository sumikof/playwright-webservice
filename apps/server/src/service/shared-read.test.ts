import { expect, it } from 'vitest'
import { SharedReads } from './shared-read.js'

const tick = () => new Promise((r) => setTimeout(r, 0))
it('同時の読み取りをまとめ、求めた時点より後に読み始めた結果を返す', async () => {
  const reads = new SharedReads<number>()
  let value = 1
  let starts = 0
  const open: (() => void)[] = []
  const work = async () => { starts++; const seen = value; await new Promise<void>((r) => open.push(r)); return seen }
  const first = reads.read('a', work)
  value = 2
  const later = [reads.read('a', work), reads.read('a', work), reads.read('a', work)]
  const other = reads.read('b', work)
  expect(starts).toBe(2)
  open.shift()!(); open.shift()!()
  expect([await first, await other]).toEqual([1, 2])
  await tick()
  expect(starts).toBe(3)
  value = 3
  const last = reads.read('a', work)
  open.shift()!()
  expect(await Promise.all(later)).toEqual([2, 2, 2])
  await tick()
  open.shift()!()
  expect(await last).toBe(3)
  await tick()
  // 終わった後は、新しく読み直す
  value = 4
  const fresh = reads.read('a', work)
  open.shift()!()
  expect(await fresh).toBe(4)
})
it('失敗しても、次の読み取りは行う', async () => {
  const reads = new SharedReads<string>()
  const bad = reads.read('a', async () => { await tick(); throw new Error('x') })
  const good = reads.read('a', async () => 'ok')
  await expect(bad).rejects.toThrow('x')
  expect(await good).toBe('ok')
  await expect(reads.read('a', async () => { throw new Error('y') })).rejects.toThrow('y')
  expect(await reads.read('a', async () => 'z')).toBe('z')
})
