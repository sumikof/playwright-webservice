import { loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { FileArtifactStore } from './artifact-store.js'
import { createLogger } from './logger.js'
import { createQueue, enqueueWith } from './queue.js'
import { Engine } from './run/engine.js'
import { startWorker } from './run/worker.js'

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL, 'worker')
const { db, pool } = createDb(config.DATABASE_URL, config.WORKER_CONCURRENCY + 2)
pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'))
const boss = createQueue(config.DATABASE_URL)
boss.on('error', (err) => logger.error({ err }, 'queue error'))
await boss.start()
const engine = new Engine({
  db, settings: { secrets: config.SECRET_KEYS, allowedHosts: config.ENGINE_ALLOWED_HOSTS, enqueue: enqueueWith(boss), artifacts: config.ARTIFACT_DIR ? new FileArtifactStore(config.ARTIFACT_DIR) : undefined }, timing: { externalLimit: config.EXTERNAL_RUN_LIMIT_MINUTES * 60 },
})
if (!config.ARTIFACT_DIR) logger.warn('ARTIFACT_DIR is not set; screenshots and traces will not be saved')
const stop = await startWorker(boss, engine, logger, { concurrency: config.WORKER_CONCURRENCY })
logger.info({ concurrency: config.WORKER_CONCURRENCY }, 'worker started')

const shutdown = async (signal: string): Promise<void> => {
  logger.info({ signal }, 'worker stopping')
  setTimeout(() => process.exit(1), config.SHUTDOWN_TIMEOUT_MS + 2000).unref()
  await stop()
  await boss.stop({ graceful: true, timeout: config.SHUTDOWN_TIMEOUT_MS })
  await pool.end()
  process.exit(0)
}
process.once('SIGTERM', () => void shutdown('SIGTERM'))
process.once('SIGINT', () => void shutdown('SIGINT'))
