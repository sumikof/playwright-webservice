import pg from 'pg'
import type { Logger } from '../logger.js'
import { EVENTS_CHANNEL } from './attempt.js'

type Listener = () => void
export interface Events {
  /** プロジェクトの実行に変化があるたびに呼ばれる。戻り値で購読をやめる */
  subscribe(projectId: string, listener: Listener): () => void
  close(): Promise<void>
}

/** PostgreSQL の通知を1本の接続で受け、購読中の画面へ配る。切れたらつなぎ直し、取り逃した分は再読込させる */
export function listenEvents(connectionString: string, logger: Logger, retryMs = 2000): Events {
  const listeners = new Map<string, Set<Listener>>()
  let client: pg.Client | undefined
  let timer: NodeJS.Timeout | undefined
  let closed = false
  const connect = async (): Promise<void> => {
    const c = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, keepAlive: true })
    let lost = false
    const retry = (err?: Error): void => {
      if (lost || closed) return
      lost = true
      logger.warn({ err }, 'event listener disconnected')
      void c.end().catch(() => {})
      timer = setTimeout(() => void connect(), retryMs)
    }
    c.on('error', retry)
    c.on('end', () => retry())
    c.on('notification', (n) => {
      const { projectId } = JSON.parse(n.payload ?? '{}') as { projectId?: string }
      for (const l of listeners.get(projectId ?? '') ?? []) l()
    })
    try {
      await c.connect()
      await c.query(`listen ${EVENTS_CHANNEL}`)
      client = c
      if (closed) await c.end()
      else for (const set of listeners.values()) for (const l of set) l()
    } catch (err) {
      retry(err as Error)
    }
  }
  void connect()
  return {
    subscribe(projectId, listener) {
      const set = listeners.get(projectId) ?? new Set()
      listeners.set(projectId, set.add(listener))
      return () => {
        set.delete(listener)
        if (set.size === 0 && listeners.get(projectId) === set) listeners.delete(projectId)
      }
    },
    async close() {
      closed = true
      clearTimeout(timer)
      await client?.end()
    },
  }
}
