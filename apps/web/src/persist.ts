import { useCallback, useState } from 'react'

/** 列・ペイン配置などをブラウザに保存する。製品版ではサーバーの user_preference に置き換える */
export function usePersisted<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(`pws.${key}`)
      return raw === null ? initial : (JSON.parse(raw) as T)
    } catch {
      return initial
    }
  })
  const set = useCallback(
    (next: T | ((prev: T) => T)) =>
      setValue((prev) => {
        const v = next instanceof Function ? next(prev) : next
        try {
          localStorage.setItem(`pws.${key}`, JSON.stringify(v))
        } catch {
          // 保存できなくても操作は続けられる
        }
        return v
      }),
    [key],
  )
  return [value, set]
}
