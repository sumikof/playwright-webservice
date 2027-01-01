import { useCallback, useEffect, useRef, useState } from 'react'

export interface Loaded<T> {
  data: T | undefined
  error: unknown
  reload: () => void
  /** 取り直しが終わるまで待てる reload */
  refresh: () => Promise<void>
}

/**
 * load は useCallback で固定して渡す。切り替え後に届いた古い応答は捨てる。
 * 取得の途中で reload したときは、その取得を終えてからもう一度取り直す。途中で捨てると、変化が続く間は何も表示できない。
 */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>): Loaded<T> {
  const [state, setState] = useState<{ from: unknown; data?: T; error?: unknown }>({ from: undefined })
  const start = useRef<() => Promise<void>>(undefined)
  useEffect(() => {
    const abort = new AbortController()
    let running: Promise<void> | undefined
    let again = false
    const run = async (): Promise<void> => {
      do {
        again = false
        await load(abort.signal).then(
          (data) => { if (!abort.signal.aborted) setState({ from: load, data }) },
          (error: unknown) => { if (!abort.signal.aborted) setState((s) => ({ ...(s.from === load ? s : {}), from: load, error })) },
        )
      } while (again && !abort.signal.aborted)
      running = undefined
    }
    start.current = () => {
      if (running) again = true
      else running = run()
      return running!
    }
    void start.current()
    return () => abort.abort()
  }, [load])
  const refresh = useCallback(() => start.current?.() ?? Promise.resolve(), [])
  const reload = useCallback(() => void refresh(), [refresh])
  const current = state.from === load
  return { data: current ? state.data : undefined, error: current ? state.error : undefined, reload, refresh }
}
