import pg from 'pg'
import { spawn } from 'node:child_process'
import { PgBoss } from 'pg-boss'
import { runMigrations } from 'graphile-worker'
const url = process.env.DATABASE_URL
const pool = new pg.Pool({ connectionString: url })
await pool.query('drop schema if exists pgboss cascade; drop schema if exists graphile_worker cascade')
await pool.query('drop table if exists spike_log; create table spike_log(lib text, worker text, job text, at timestamptz default clock_timestamp())')
const boss = new PgBoss({ connectionString: url, useListenNotify: true })
boss.on('error', (e) => console.error(e.message))
await boss.start()
await boss.createQueue('step', { notify: true, heartbeatSeconds: 10, expireInSeconds: 600, retryLimit: 3 })
await runMigrations({ connectionString: url })
const send = {
  boss: (client, id, opt = {}) => boss.send('step', { id }, { ...opt, db: { executeSql: (t, v) => client.query(t, v) } }),
  graphile: (client, id, opt = {}) => client.query('select graphile_worker.add_job($1, $2::json, run_at := now() + make_interval(secs => $3))', ['step', JSON.stringify({ id }), opt.startAfter ?? 0]),
}
const start = (lib, name, hang) => new Promise((ok) => { const p = spawn('node', ['worker.mjs', lib, name, hang ? '1' : ''], { stdio: ['ignore', 'pipe', 'inherit'] }); p.stdout.once('data', () => ok(p)) })
const count = async (lib, where = 'true') => +(await pool.query(`select count(distinct job) n from spike_log where lib=$1 and ${where}`, [lib])).rows[0].n
const until = async (f, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return Date.now() - t; await new Promise((r) => setTimeout(r, 20)) } return null }
const tx = async (f, end) => { const c = await pool.connect(); await c.query('begin'); await f(c); await c.query(end); c.release() }

for (const lib of ['boss', 'graphile']) {
  const r = { lib }
  // 1. ロールバックした登録は配信されず、コミットした登録だけ配信される
  await tx((c) => send[lib](c, 'rolledback'), 'rollback')
  await tx((c) => send[lib](c, 'committed'), 'commit')
  // 2. 実行中のWorkerをSIGKILLし、別Workerに再配信されるまで
  const a = await start(lib, 'A', true)
  r.firstDeliveryMs = await until(() => count(lib, "job='committed'"), 5000)
  r.rolledBackDelivered = await count(lib, "job='rolledback'")
  await new Promise((s) => setTimeout(s, 500))
  a.kill('SIGKILL')
  const b = await start(lib, 'B', false)
  r.crashRedeliveryMs = await until(async () => (await count(lib, "worker='B' and job='committed'")) === 1, 40_000)
  // 3. 遅延ジョブの誤差
  const t = Date.now()
  await send[lib](pool, 'delayed', { startAfter: 3 })
  await until(() => count(lib, "job='delayed'"), 8000)
  r.delay3sActualMs = Date.now() - t
  // 4. 2000件の登録と処理
  const t1 = Date.now()
  await tx(async (c) => { for (let i = 0; i < 2000; i++) await send[lib](c, `bulk${i}`) }, 'commit')
  r.enqueue2000Ms = Date.now() - t1
  r.drain2000Ms = await until(async () => (await count(lib, "job like 'bulk%'")) === 2000, 120_000)
  r.duplicates = +(await pool.query("select count(*)-count(distinct job) n from spike_log where lib=$1 and job like 'bulk%'", [lib])).rows[0].n
  b.kill('SIGKILL')
  console.log(JSON.stringify(r))
}
console.log('superuser:', (await pool.query('select usesuper from pg_user where usename=current_user')).rows[0].usesuper)
await boss.stop({ graceful: false }); await pool.end(); process.exit(0)
