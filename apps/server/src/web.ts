import { serve } from '@hono/node-server'
import { loadConfig } from './config.js'
import { createDb, createReadyCheck } from './db/client.js'
import { createApp } from './http/app.js'
import { createLogger } from './logger.js'

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL, 'web')
const { db, pool } = createDb(config.DATABASE_URL)
pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'))

const app = createApp({ logger, db, settings: { secrets: config.SECRET_KEYS, allowedHosts: config.ENGINE_ALLOWED_HOSTS }, webRoot: config.WEB_ROOT, checkReady: createReadyCheck(pool) })
const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => logger.info({ port: info.port }, 'web started'))

const shutdown = (signal: string): void => {
  logger.info({ signal }, 'web stopping')
  setTimeout(() => process.exit(1), config.SHUTDOWN_TIMEOUT_MS).unref()
  server.close(() => void pool.end().then(() => process.exit(0)))
}
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
