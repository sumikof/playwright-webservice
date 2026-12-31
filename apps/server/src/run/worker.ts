import type { PgBoss } from 'pg-boss'
import type { Logger } from '../logger.js'
import { STEP_QUEUE } from '../queue.js'
import type { Engine } from './engine.js'

/** ジョブの受け取りと掃引を始める。戻り値で止める(処理中の工程は終わるまで待つ) */
export async function startWorker(boss: PgBoss, engine: Engine, logger: Logger, opts: { concurrency: number; sweepMs?: number }): Promise<() => Promise<void>> {
  await boss.work<{ id: string }>(STEP_QUEUE, { pollingIntervalSeconds: 0.5, localConcurrency: opts.concurrency, burstWhenBatchFull: true }, async ([job]) => {
    const stepId = job!.data.id
    try {
      await engine.handle(stepId)
    } catch (err) {
      logger.error({ err, stepId }, 'step failed unexpectedly')
      await engine.postpone(stepId)
    }
  })
  let stopped = false
  let running: Promise<unknown> = Promise.resolve()
  let timer: NodeJS.Timeout
  const sweep = (): void => {
    running = engine.sweep()
      .then((n) => { if (n > 0) logger.warn({ steps: n }, 'recovered overdue steps') }, (err: unknown) => logger.error({ err }, 'sweep failed'))
      .then(() => { if (!stopped) timer = setTimeout(sweep, opts.sweepMs ?? 5000) })
  }
  sweep()
  return async () => {
    stopped = true
    clearTimeout(timer)
    await running
  }
}
