import { serve } from '@hono/node-server'
import { authSettings, loadConfig } from './config.js'
import { createDb, createReadyCheck, waitUntilReady } from './db/client.js'
import { createApp } from './http/app.js'
import { FileArtifactStore } from './artifact-store.js'
import { createLogger } from './logger.js'
import { createQueue, enqueueWith } from './queue.js'
import { listenEvents } from './run/events.js'

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL, 'web')
const { db, pool } = createDb(config.DATABASE_URL)
pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'))
const checkReady = createReadyCheck(pool)
await waitUntilReady(checkReady, logger)
// 画面側はジョブを登録するだけ。保守はWorkerに任せる
const boss = createQueue(config.DATABASE_URL, { max: 1, supervise: false })
boss.on('error', (err) => logger.error({ err }, 'queue error'))
await boss.start()
const events = listenEvents(config.DATABASE_URL, logger)

const app = createApp({
  logger, db, events, settings: { auth: authSettings(config), publicUrl: config.PUBLIC_URL, secrets: config.SECRET_KEYS, allowedHosts: config.ENGINE_ALLOWED_HOSTS, enqueue: enqueueWith(boss), artifacts: config.ARTIFACT_DIR ? new FileArtifactStore(config.ARTIFACT_DIR) : undefined }, webRoot: config.WEB_ROOT, checkReady,
})
const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => logger.info({ port: info.port }, 'web started'))

const shutdown = (signal: string): void => {
  logger.info({ signal }, 'web stopping')
  setTimeout(() => process.exit(1), config.SHUTDOWN_TIMEOUT_MS).unref()
  // 進捗の通知は開いたままになるため、処理中の要求が終わるのを少し待ってから接続を閉じる
  setTimeout(() => 'closeAllConnections' in server && server.closeAllConnections(), 3000).unref()
  server.close(() => void Promise.allSettled([events.close(), boss.stop({ graceful: false }), pool.end()]).then(() => process.exit(0)))
}
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
