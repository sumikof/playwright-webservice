// 実playwright-apiの前に障害注入プロキシを置き、Workerを強制終了しながら検証する
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { PgBoss } from 'pg-boss'
const url = process.env.DATABASE_URL; const target = 4410; const S = process.env.SPIKE_DIR
const pool = new pg.Pool({ connectionString: url })
const q = async (t, v) => (await pool.query(t, v)).rows
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let posts = 0; let mode = 'pass'; let onPost = () => {}
const proxy = http.createServer((req, res) => {
  const up = http.request({ port: target, path: req.url, method: req.method, headers: req.headers }, (r) => {
    const chunks = []; r.on('data', (d) => chunks.push(d)); r.on('end', () => {
      if (req.method === 'POST') { posts++; onPost(); if (mode === 'drop') { mode = 'pass'; return req.socket.destroy() } if (mode === 'hang') { mode = 'pass'; return } }
      res.writeHead(r.statusCode, r.headers); res.end(Buffer.concat(chunks)) }) })
  up.on('error', () => req.socket.destroy()); req.pipe(up)
}).listen(4411)
const start = (cmd, args, env, cwd, ready) => new Promise((ok) => { const p = spawn(cmd, args, { env: { ...process.env, ...env }, cwd, stdio: ['ignore', 'pipe', 'pipe'] }); p.stdout.on('data', (d) => { if (String(d).includes(ready)) ok(p) }); p.stderr.on('data', (d) => { if (!/Experimental|trace-warnings/.test(d)) process.stderr.write(d) }) })
const startWorker = () => start('node', ['worker.mjs'], { API_URL: 'http://localhost:4411' }, '.', 'ready')
const startApi = () => start('node', ['--import', 'tsx', 'src/index.ts'], { PORT: target, BASE_URL: 'http://localhost:4321', RUNS_DIR: `${S}/runs2`, SCENARIO_TIMEOUT_MS: '6000', PLAYWRIGHT_BROWSERS_PATH: `${S}/pwb` }, process.env.PLAYWRIGHT_API_DIR, 'listening')
const kill = (p) => new Promise((r) => { p.once('exit', r); p.kill('SIGKILL') })
const boss = new PgBoss({ connectionString: url }); await boss.start(); await boss.createQueue('step', { notify: true, heartbeatSeconds: 10, retryLimit: 5 })
const GOOD = { email: 'user@example.com', password: 'correct-password' }; const SLOW = { ...GOOD, password: 'x' }
async function create(steps) {
  const [u] = await q(`insert into app_user(display_name) values('t') returning id`); const [p] = await q(`insert into project(code,name) values($1,'p') returning id`, [randomUUID()])
  const [e] = await q(`insert into environment(project_id,name) values($1,'e') returning id`, [p.id]); const [s] = await q(`insert into test_spec(project_id,kind,code,name) values($1,'scenario','s','s') returning id`, [p.id])
  const [c] = await q(`insert into test_case(project_id,spec_id,code,position) values($1,$2,'c',1) returning id`, [p.id, s.id]); const [r] = await q(`insert into asset_revision(project_id,asset_type,asset_id,revision,content_hash,content) values($1,'spec',$2,1,'h','{}') returning id`, [p.id, s.id])
  const [b] = await q(`insert into run_batch(project_id,environment_id,requested_by,idempotency_key) values($1,$2,$3,'k') returning id`, [p.id, e.id, u.id]); const [x] = await q(`insert into execution(project_id,batch_id,case_id,environment_id) values($1,$2,$3,$4) returning id`, [p.id, b.id, c.id, e.id])
  const [a] = await q(`insert into execution_attempt(project_id,execution_id,attempt_no,requested_by,spec_revision_id,case_revision_id) values($1,$2,1,$3,$4,$4) returning id`, [p.id, x.id, u.id, r.id])
  for (const [i, st] of steps.entries()) await q(`insert into step_execution(project_id,attempt_id,step_path,kind,side_effect,status,input,next_check_at) values($1,$2,$3,$4,$5,$6,$7,$8)`, [p.id, a.id, String(i + 1), st.kind ?? 'operation', st.effect ?? 'write', i ? 'BLOCKED' : 'READY', JSON.stringify(st.input ?? GOOD), i ? null : new Date()])
  return { attempt: a.id, project: p.id, env: e.id }
}
const state = async (a) => (await q('select status from step_execution where attempt_id=$1 order by step_path', [a])).map((r) => r.status).join(',')
const until = async (f, what, ms = 60_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return Date.now() - t; await sleep(50) } throw new Error(`timeout: ${what}`) }
const ok = (m) => console.log('OK  ', m)

let api = await startApi(); let w = await startWorker()
{ posts = 0; const x = await create([{}, {}]); await until(async () => (await state(x.attempt)) === 'COMPLETED,COMPLETED', 'happy'); assert.equal(posts, 2); assert.equal((await q('select * from run_variable where attempt_id=$1', [x.attempt])).length, 2); ok('正常系: 2工程を順に実行し、変数を保存。送信2回') }
{ posts = 0; mode = 'drop'; const x = await create([{}]); await until(async () => (await state(x.attempt)) === 'RECONCILE', 'drop'); await sleep(12_000); assert.equal(await state(x.attempt), 'RECONCILE'); assert.equal(posts, 1); ok('AT-07 受付直後に応答消失(更新系): 照合待ちで停止し、12秒後も再送なし。送信1回') }
{ posts = 0; mode = 'drop'; const x = await create([{ effect: 'read' }]); await until(async () => (await state(x.attempt)) === 'COMPLETED', 'read'); assert.equal(posts, 2); ok('応答消失(読取系): 自動で再試行して完了。送信2回') }
{ posts = 0; mode = 'hang'; const x = await create([{}]); await new Promise((r) => { onPost = r }); onPost = () => {}; await kill(w); w = await startWorker(); const ms = await until(async () => (await state(x.attempt)) === 'RECONCILE', 'kill-submit'); await sleep(3000); assert.equal(posts, 1); ok(`送信中にWorkerをSIGKILL: 別Workerが${(ms / 1000).toFixed(1)}秒後に照合待ちへ移行。送信1回`) }
{ posts = 0; const x = await create([{ input: SLOW }]); await until(async () => (await state(x.attempt)) === 'RUNNING', 'running'); await kill(w); w = await startWorker(); await until(async () => (await state(x.attempt)) === 'ERROR', 'resume'); const [s] = await q('select outcome_uncertain u, reason from step_execution where attempt_id=$1', [x.attempt]); assert.equal(s.u, true); assert.equal(posts, 1); ok(`外部実行中にWorkerをSIGKILL: 照会を再開し結果を回収(${s.reason})。送信1回、更新有無は「不明」と記録`) }
{ posts = 0; const x = await create([{ input: SLOW }]); await until(async () => (await state(x.attempt)) === 'RUNNING', 'running'); await kill(api); await sleep(1500); assert.equal(await state(x.attempt), 'RUNNING'); api = await startApi(); await until(async () => (await state(x.attempt)) === 'RECONCILE', 'api restart'); assert.equal(posts, 1); ok('playwright-apiを強制再起動: 停止中は照会を継続し、interrupted を受けて照合待ちへ。送信1回') }
{ posts = 0; const x = await create([{ input: SLOW }]); await until(async () => (await state(x.attempt)) === 'RUNNING', 'running'); await kill(api); await rm(`${S}/runs2`, { recursive: true, force: true }); api = await startApi(); await until(async () => (await state(x.attempt)) === 'RECONCILE', '404'); assert.equal(posts, 1); ok('playwright-apiの保存領域ごと消失(404): 未実行と決めつけず照合待ちへ。送信1回') }
{ posts = 0; const x = await create([{}, { kind: 'wait', effect: 'read' }, {}]); await until(async () => (await state(x.attempt)) === 'COMPLETED,WAITING,BLOCKED', 'wait'); await kill(w); await sleep(1000); await q(`insert into external_signal(project_id,environment_id,key,dedupe_key) values($1,$2,'batch-done','n1')`, [x.project, x.env]); w = await startWorker(); await until(async () => (await state(x.attempt)) === 'COMPLETED,COMPLETED,COMPLETED', 'resume wait'); assert.equal(posts, 2); assert.equal((await q(`select value from run_variable where attempt_id=$1 and name='user_1'`, [x.attempt]))[0].value, 'テストユーザー'); ok('AT-06 待機中にWorker停止、停止中に通知到着: 再起動後に条件成立を検知し後続を実行。変数も保持') }
{ posts = 0; await kill(w); const x = await create([{}]); await q(`delete from pgboss.job`); w = await startWorker(); await until(async () => (await state(x.attempt)) === 'COMPLETED', 'sweep'); assert.equal(posts, 1); ok('キューの全ジョブ消失: 正本からの掃引で回復') }
await kill(w); await kill(api); process.exit(0)
