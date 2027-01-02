// 永続実行の実証Worker。正本はstep_execution、ジョブは配送のみ。状態遷移は製品の @pws/shared を使う
import pg from 'pg'
import { PgBoss } from 'pg-boss'
import { deriveAttemptStatus, transition } from '@pws/shared'
const url = process.env.DATABASE_URL
const api = process.env.API_URL
const pool = new pg.Pool({ connectionString: url })
const boss = new PgBoss({ connectionString: url, useListenNotify: true, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 })
boss.on('error', (e) => console.error('boss', e.message))
const tx = async (f) => { const c = await pool.connect(); try { await c.query('begin'); const r = await f(c); await c.query('commit'); return r } catch (e) { await c.query('rollback'); throw e } finally { c.release() } }
const enqueue = (c, id, after = 0) => boss.send('step', { id }, { startAfter: after, db: { executeSql: (t, v) => c.query(t, v) } })
const lock = async (c, id) => (await c.query('select * from step_execution where id=$1 for update', [id])).rows[0]
/** 遷移・試行状態・次の照会予定・ジョブ登録を同一トランザクションで保存する */
async function apply(c, step, event, extra = {}, next = null) {
  const s = transition({ status: step.status, sideEffect: step.side_effect, outcomeUncertain: step.outcome_uncertain }, event)
  await c.query(`update step_execution set status=$2, outcome_uncertain=$3, output=coalesce($4,output), reason=$5, next_check_at=case when $6::float is null then null else now()+make_interval(secs=>$6) end, version=version+1 where id=$1`,
    [step.id, s.status, s.outcomeUncertain, extra.output ? JSON.stringify(extra.output) : null, extra.reason ?? null, next])
  if (s.status === 'COMPLETED') {
    for (const [name, value] of Object.entries(extra.variables ?? {})) await c.query('insert into run_variable(attempt_id,name,value,source_step_id) values ($1,$2,$3,$4)', [step.attempt_id, name, JSON.stringify(value), step.id])
    const { rows } = await c.query(`select * from step_execution where attempt_id=$1 and status='BLOCKED' order by step_path limit 1 for update`, [step.attempt_id])
    if (rows[0]) { await apply(c, rows[0], { type: 'dependenciesMet' }, {}, 0); await enqueue(c, rows[0].id) }
  }
  const { rows } = await c.query('select status from step_execution where attempt_id=$1', [step.attempt_id])
  await c.query('update execution_attempt set status=$2 where id=$1', [step.attempt_id, deriveAttemptStatus('RUN', rows.map((r) => r.status))])
}
async function handle(id) {
  const plan = await tx(async (c) => {
    const step = await lock(c, id)
    if (step.status === 'READY' && step.kind === 'wait') { await apply(c, step, { type: 'startWaiting' }, { reason: '通知待ち' }, 1); return }
    if (step.status === 'READY') {
      const { rows: [{ n }] } = await c.query('select count(*)::int+1 n from step_submission where step_execution_id=$1', [id])
      const { rows: [sub] } = await c.query('insert into step_submission(step_execution_id,submission_no,api_base_url) values ($1,$2,$3) returning request_id', [id, n, api])
      await apply(c, step, { type: 'submit' }, {}, 8) // 応答を待つ上限(4秒)より後に掃引対象になる
      return { submit: sub.request_id, input: step.input }
    }
    if (step.status === 'SUBMITTING') { // 送信中に落ちたWorkerの後始末。更新系は再送せず照合へ
      await c.query(`update step_submission set outcome='unknown' where step_execution_id=$1 and outcome='pending'`, [id])
      await apply(c, step, { type: 'responseLost' }, { reason: '送信結果が不明' }, step.side_effect === 'read' ? 0 : null)
      if (step.side_effect === 'read') await enqueue(c, id)
      return
    }
    if (step.status === 'WAITING') {
      const { rows } = await c.query('select 1 from external_signal where project_id=$1 and key=$2', [step.project_id, 'batch-done'])
      if (rows.length) await apply(c, step, { type: 'conditionMet' })
      else await c.query(`update step_execution set next_check_at=now()+interval '1 second' where id=$1`, [id])
      return
    }
    if (step.status === 'RUNNING') { const { rows: [s] } = await c.query('select external_run_id from step_submission where step_execution_id=$1 order by submission_no desc limit 1', [id]); return { poll: s.external_run_id } }
  })
  if (plan?.submit) {
    let event = { type: 'responseLost' }; let runId = null
    try {
      const r = await fetch(`${api}/scenarios/login/runs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-client-request-id': plan.submit }, body: JSON.stringify(plan.input), signal: AbortSignal.timeout(4000) })
      if (r.status === 202) { runId = (await r.json()).runId; event = { type: 'accepted' } } else event = { type: r.status === 503 ? 'notAccepted' : 'rejected' }
    } catch { /* 応答なし */ }
    await tx(async (c) => {
      const step = await lock(c, id)
      const retry = event.type === 'notAccepted' || (event.type === 'responseLost' && step.side_effect === 'read')
      await c.query('update step_submission set outcome=$2, external_run_id=$3 where request_id=$1', [plan.submit, { accepted: 'accepted', notAccepted: 'not_accepted', rejected: 'rejected', responseLost: 'unknown' }[event.type], runId])
      await apply(c, step, event, { reason: event.type === 'responseLost' ? '応答を受け取れませんでした' : null }, event.type === 'accepted' || retry ? 1 : null)
    })
  } else if (plan?.poll) {
    let run
    try { const r = await fetch(`${api}/scenarios/login/runs/${plan.poll}`, { signal: AbortSignal.timeout(4000) }); run = r.status === 404 ? { status: 'lost' } : r.ok ? await r.json() : null } catch { run = null }
    await tx(async (c) => {
      const step = await lock(c, id)
      if (step.status !== 'RUNNING') return
      if (!run || run.status === 'queued' || run.status === 'running') return c.query(`update step_execution set next_check_at=now()+interval '1 second' where id=$1`, [id]) // 照会の失敗は結果不明ではない。照会を続ける
      if (run.status === 'passed') return apply(c, step, { type: 'externalSucceeded' }, { output: run.data, variables: { [`user_${step.step_path}`]: run.data.userName } })
      if (run.status === 'failed') return apply(c, step, { type: 'externalFailed' }, { reason: run.error.message.split('\n')[0] })
      return apply(c, step, { type: 'externalUnknown' }, { reason: `外部実行が中断または消失(${run.status})` }, step.side_effect === 'read' ? 0 : null)
    })
  }
}
await boss.start()
await boss.work('step', { pollingIntervalSeconds: 0.5, localConcurrency: 4, burstWhenBatchFull: true }, async ([job]) => handle(job.data.id))
// 掃引: 予定時刻を過ぎた工程を再登録する。ジョブが失われても、キューの再配信を待たずに回復する
setInterval(() => void tx(async (c) => {
  const { rows } = await c.query(`select id from step_execution where next_check_at < now() order by next_check_at limit 100 for update skip locked`)
  for (const r of rows) { await c.query(`update step_execution set next_check_at=now()+interval '8 seconds' where id=$1`, [r.id]); await enqueue(c, r.id) }
}).catch((e) => console.error('sweep', e.message)), 500)
console.log('ready')
