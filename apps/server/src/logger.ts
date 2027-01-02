import { pino, type DestinationStream, type Logger } from 'pino'

/** DBのエラーは、本文に送った値(機密を含む)が入る。種類と場所だけを残す */
export function describeError(err: unknown): unknown {
  if (!(err instanceof Error)) return { type: typeof err }
  const e = err as Error & Record<string, unknown>
  const fromDb = 'severity' in e || 'query' in e || 'params' in e
  const cause = e.cause === undefined ? undefined : describeError(e.cause)
  const frames = (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).join('\n')
  const known = Object.fromEntries(['code', 'constraint', 'table', 'column', 'routine', 'syscall'].flatMap((k) => (typeof e[k] === 'string' ? [[k, e[k]]] : [])))
  return { type: e.name, message: fromDb ? 'データベースの処理に失敗しました' : e.message, ...known, stack: frames, ...(cause !== undefined && { cause }) }
}

export function createLogger(level: string, component: string, destination?: DestinationStream): Logger {
  const options = { level, base: { component }, serializers: { err: describeError }, redact: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.token', '*.secret'] }
  return destination ? pino(options, destination) : pino(options)
}
export type { Logger }
