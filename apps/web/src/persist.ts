import { useCallback, useRef, useState } from 'react'
import { api } from './api'

/** 列・ペイン配置などの個人設定。どの端末でも同じ配置になるようサーバーに保存する */
let saved: Record<string, unknown> = {}
const waiting = new Map<string, ReturnType<typeof setTimeout>>()
export const initPreferences = (values: Record<string, unknown>): void => { saved = { ...values } }

function send(key: string): void {
  clearTimeout(waiting.get(key))
  waiting.delete(key)
  // 保存できなくても操作は続けられるため、失敗は知らせない
  void api('PUT', `/me/preferences/${key}`, { body: { value: saved[key] }, keepalive: true }).catch(() => {})
}
// 変更の直後に画面を閉じても失わない
addEventListener('pagehide', () => [...waiting.keys()].forEach(send))

function store(key: string, value: unknown): void {
  saved[key] = value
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
