// 使い方: node worker.mjs <boss|graphile> <A|B> <ハングするか>。受信をDBへ記録する
import pg from 'pg'
const [, , lib, name, hang] = process.argv
const url = process.env.DATABASE_URL
const log = new pg.Pool({ connectionString: url })
const record = (id) => log.query('insert into spike_log(lib, worker, job) values ($1,$2,$3)', [lib, name, id])
if (lib === 'boss') {
  const { PgBoss } = await import('pg-boss')
  const boss = new PgBoss({ connectionString: url, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1, useListenNotify: true })
  boss.on('error', (e) => console.error(e.message))
  await boss.start()
  await boss.work('step', { pollingIntervalSeconds: 0.5, batchSize: 1, localConcurrency: 10, burstWhenBatchFull: true }, async ([job]) => {
    await record(job.data.id)
    if (hang) await new Promise(() => setInterval(() => {}, 1000))
  })
} else {
  const { run } = await import('graphile-worker')
  await run({ connectionString: url, concurrency: 10, pollInterval: 500, noHandleSignals: true, taskList: { step: async (p) => { await record(p.id); if (hang) await new Promise(() => setInterval(() => {}, 1000)) } } })
}
console.log('ready')
