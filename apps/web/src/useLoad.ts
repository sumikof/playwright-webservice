import { useCallback, useEffect, useState } from 'react'

export interface Loaded<T> {
  data: T | undefined
  error: unknown
  reload: () => void
}

/** load は useCallback で固定して渡す。切り替え後に届いた古い応答は捨てる */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>): Loaded<T> {
  const [state, setState] = useState<{ from: unknown; data?: T; error?: unknown }>({ from: undefined })
  const [round, setRound] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    load(abort.signal).then(
      (data) => { if (!abort.signal.aborted) setState({ from: load, data }) },
      (error: unknown) => { if (!abort.signal.aborted) setState((s) => ({ ...(s.from === load ? s : {}), from: load, error })) },
    )
    return () => abort.abort()
  }, [load, round])
  const reload = useCallback(() => setRound((n) => n + 1), [])
  const current = state.from === load
  return { data: current ? state.data : undefined, error: current ? state.error : undefined, reload }
}
