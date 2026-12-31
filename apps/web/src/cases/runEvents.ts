import { useEffect, useState } from 'react'

/**
 * 実行の変化が届くたびに refresh を呼ぶ。取得に時間がかかるときは、そのぶん間隔を空ける。
 * 見えていないタブは、接続数を使わないように閉じ、戻ったときに取り直す。
 */
export function useRunEvents(projectId: string, refresh: () => Promise<void>): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let source: EventSource | undefined
    let timer: number | undefined
    let state: 'idle' | 'busy' | 'again' = 'idle'
    let closed = false
    const run = async (): Promise<void> => {
      if (state !== 'idle') { state = 'again'; return }
      state = 'busy'
      const started = performance.now()
      await refresh().catch(() => {})
      if (closed) return
      setTick((n) => n + 1)
      setTimeout(() => {
        const again = state === 'again'
        state = 'idle'
        if (again && !closed) void run()
      }, Math.min(5000, Math.max(300, (performance.now() - started) * 3)))
    }
    const open = (): void => {
      clearTimeout(timer)
      source?.close()
      if (closed || document.hidden) return
      source = new EventSource(`/api/v1/projects/${projectId}/events`)
      source.addEventListener('change', () => void run())
      // 一時的な切断はブラウザーがつなぎ直す。拒否されたときだけ、間隔を空けて試す
      source.onerror = () => { if (source?.readyState === EventSource.CLOSED) timer = window.setTimeout(open, 10_000) }
    }
    open()
    document.addEventListener('visibilitychange', open)
    return () => {
      closed = true
      clearTimeout(timer)
      source?.close()
      document.removeEventListener('visibilitychange', open)
    }
  }, [projectId, refresh])
  return tick
}
