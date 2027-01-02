import type { PgBoss } from 'pg-boss'
import type { Logger } from '../logger.js'
import { STEP_QUEUE } from '../queue.js'
import { fetchArtifacts } from './artifacts.js'
import type { Engine } from './engine.js'

/** ジョブの受け取りと掃引を始める。戻り値で止める(処理中の工程は終わるまで待つ) */
export async function startWorker(boss: PgBoss, engine: Engine, logger: Logger, opts: { concurrency: number; sweepMs?: number }): Promise<() => Promise<void>> {
  // 証跡は判定を待たせないよう、工程の処理とは別に1つずつ取り込む
  let collecting: Promise<void> | undefined
  const collect = (): void => {
    collecting ??= fetchArtifacts(engine.deps, logger, () => stopped)
      .catch((err: unknown) => logger.error({ err }, 'collecting artifacts failed'))
      .finally(() => { collecting = undefined })
  }
  // 画面の操作の続きの確認。接続先の応答が遅くても、掃引を待たせない
  let following: Promise<unknown> | undefined
  const follow = (): void => {
    following ??= engine.follow()
      .catch((err: unknown) => logger.error({ err }, 'following state checks failed'))
      .finally(() => { following = undefined })
  }
  let stopped = false
  await boss.work<{ id: string; force?: boolean }>(STEP_QUEUE, { pollingIntervalSeconds: 0.5, localConcurrency: opts.concurrency, burstWhenBatchFull: true }, async ([job]) => {
    const stepId = job!.data.id
    try {
      await engine.handle(stepId, job!.data.force)
      collect()
    } catch (err) {
      logger.error({ err, stepId }, 'step failed unexpectedly')
      await engine.postpone(stepId)
    }
  })
  let running: Promise<unknown> = Promise.resolve()
  let timer: NodeJS.Timeout
  const sweep = (): void => {
    running = engine.sweep()
      .then((n) => { if (n > 0) logger.warn({ steps: n }, 'recovered overdue steps') }, (err: unknown) => logger.error({ err }, 'sweep failed'))
      .then(collect)
      .then(follow)
      .then(() => { if (!stopped) timer = setTimeout(sweep, opts.sweepMs ?? 5000) })
  }
  sweep()
  return async () => {
    stopped = true
    clearTimeout(timer)
    // 新しい工程を受け取るのを先にやめる。止まる直前に送ると、応答を記録できず結果不明になる
    await boss.offWork(STEP_QUEUE, { wait: false })
    await running
    await collecting
    await following
  }
}
