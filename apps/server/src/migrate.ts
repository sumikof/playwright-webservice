import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { loadConfig } from './config.js'
import { createDb, migrationsFolder } from './db/client.js'
import { createQueue } from './queue.js'

const config = loadConfig()
const { db, pool } = createDb(config.DATABASE_URL)
// 複数Podから同時に起動しても一つずつ実行する
const lock = await pool.connect()
try {
  await lock.query("select pg_advisory_lock(hashtext('pws.migrate'))")
  await migrate(db, { migrationsFolder })
  // ジョブキューの表もここで用意し、Web/Workerの実行ユーザーにDDL権限を要求しない
  const boss = createQueue(config.DATABASE_URL, { migrate: true })
  await boss.start()
  await boss.stop({ graceful: false })
  console.log('migration completed')
} finally {
  await lock.query("select pg_advisory_unlock(hashtext('pws.migrate'))")
  lock.release()
  await pool.end()
}
