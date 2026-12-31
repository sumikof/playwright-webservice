import { loadConfig } from './config.js'
import { createLogger } from './logger.js'
import { createQueue } from './queue.js'

/** Workerの起動・停止の骨格。工程を処理するハンドラはPhase 1で登録する */
const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL, 'worker')
const boss = createQueue(config.DATABASE_URL)
boss.on('error', (err) => logger.error({ err }, 'queue error'))
await boss.start()
logger.info('worker started (no handlers registered)')

const shutdown = async (signal: string): Promise<void> => {
  logger.info({ signal }, 'worker stopping')
  await boss.stop({ graceful: true, timeout: config.SHUTDOWN_TIMEOUT_MS })
  process.exit(0)
}
process.once('SIGTERM', () => void shutdown('SIGTERM'))
process.once('SIGINT', () => void shutdown('SIGINT'))
