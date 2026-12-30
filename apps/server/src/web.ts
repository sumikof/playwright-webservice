import { serve } from '@hono/node-server'
import { loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { createApp } from './http/app.js'
import { createLogger } from './logger.js'

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL, 'web')
const { pool } = createDb(config.DATABASE_URL)
pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'))

const app = createApp({
  logger,
  checkReady: async () => {
    await pool.query('select 1 from project limit 1')
  },
})
const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => logger.info({ port: info.port }, 'web started'))

const shutdown = (signal: string): void => {
  logger.info({ signal }, 'web stopping')
  setTimeout(() => process.exit(1), config.SHUTDOWN_TIMEOUT_MS).unref()
  server.close(() => void pool.end().then(() => process.exit(0)))
}
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
