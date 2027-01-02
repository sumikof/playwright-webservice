import { useEffect } from 'react'

let unsaved: (() => number) | undefined
/** 未保存の編集があれば、画面を離れてよいか確かめる */
export const canLeave = (): boolean => {
  const n = unsaved?.() ?? 0
  return n === 0 || confirm(`保存していない変更が${n.toLocaleString()}件あります。破棄して移動しますか？`)
}

export function useUnsaved(count: number): void {
  useEffect(() => {
    unsaved = () => count
    const warn = (e: BeforeUnloadEvent): void => { if (count > 0) e.preventDefault() }
    addEventListener('beforeunload', warn)
    return () => {
      unsaved = undefined
      removeEventListener('beforeunload', warn)
    }
  }, [count])
}
