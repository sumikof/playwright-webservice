import { useCallback, useRef, useState } from 'react'
import { api } from './api'

/** 列・ペイン配置などの個人設定。どの端末でも同じ配置になるようサーバーに保存する */
let saved: Record<string, unknown> = {}
const waiting = new Map<string, ReturnType<typeof setTimeout>>()
/** サーバーに届いたことを確かめていない設定 */
const unsaved = new Set<string>()
const LEFT = 'pws.unsavedPreferences'
let owner = ''

/** 変更の直後に読み込み直すと、保存より先に前の設定を受け取ることがある。届いていない分は、この画面に残したものを使う */
export function initPreferences(userId: string, values: Record<string, unknown>): void {
  owner = userId
  saved = { ...values }
  let left: { owner?: string; values?: Record<string, unknown> } = {}
  try { left = JSON.parse(sessionStorage.getItem(LEFT) ?? '{}') as typeof left; sessionStorage.removeItem(LEFT) } catch { /* 読めなければ、サーバーの設定を使う */ }
  if (left.owner === userId) for (const [key, value] of Object.entries(left.values ?? {})) store(key, value)
}

function send(key: string): void {
  clearTimeout(waiting.get(key))
  waiting.delete(key)
  const value = saved[key]
  // 保存できなくても操作は続けられるため、失敗は知らせない
  void api('PUT', `/me/preferences/${key}`, { body: { value }, keepalive: true }).then(() => { if (saved[key] === value) unsaved.delete(key) }, () => {})
}
// 変更の直後に画面を閉じたり、読み込み直したりしても失わない
addEventListener('pagehide', () => {
  try { if (unsaved.size > 0) sessionStorage.setItem(LEFT, JSON.stringify({ owner, values: Object.fromEntries([...unsaved].map((k) => [k, saved[k]])) })) } catch { /* 残せなくても、下の保存は試みる */ }
  ;[...waiting.keys()].forEach(send)
})

function store(key: string, value: unknown): void {
  saved[key] = value
  unsaved.add(key)
  clearTimeout(waiting.get(key))
  waiting.set(key, setTimeout(() => send(key), 400))
}

export function usePersisted<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => (saved[key] as T | undefined) ?? initial)
  const latest = useRef(value)
  const set = useCallback((next: T | ((prev: T) => T)) => {
    latest.current = next instanceof Function ? next(latest.current) : next
    setValue(latest.current)
    store(key, latest.current)
  }, [key])
  return [value, set]
}
