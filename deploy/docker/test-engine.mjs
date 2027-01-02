// deploy/docker/test-engine.sh から使う。動いている本システムに、外から HTTPS で操作する
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const [base, project] = process.argv.slice(2)
const PASSWORD = 'correct-password'
let failures = 0
const check = (name, ok, detail) => {
  if (!ok) failures++
  console.log(`${ok ? 'OK' : 'NG'}: ${name}${detail === undefined ? '' : `（${typeof detail === 'string' ? detail : JSON.stringify(detail)}）`}`)
}
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 28 })

let cookie = '', csrf = ''
const raw = (method, path, body, headers = {}) => fetch(`${base}/api/v1${path}`, { method, headers: { cookie, origin: base, 'x-csrf-token': csrf, ...(body && { 'content-type': 'application/json' }), ...headers }, ...(body && { body: JSON.stringify(body) }) })
const call = async (method, path, body, headers) => {
  const res = await raw(method, path, body, headers)
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`)
  return text ? JSON.parse(text) : undefined
}
const version = (v) => ({ 'if-match': `"${v}"` })
const until = async (label, done, seconds = 60) => {
  for (const end = Date.now() + seconds * 1000; !(await done()); await sleep(250)) if (Date.now() > end) throw new Error(`時間切れ: ${label}`)
}

const login = await raw('POST', '/auth/login', { loginName: 'admin', password: 'docker test password', method: 'local' })
cookie = login.headers.get('set-cookie').split(';')[0]
csrf = (await call('GET', '/me')).csrfToken
const { id } = await call('POST', '/projects', { code: 'REAL', name: '実物での確認', joinAsAdmin: true })
const P = `/projects/${id}`
const system = await call('POST', `${P}/systems`, { code: 'demo', name: 'デモ業務' })
const env = await call('POST', `${P}/environments`, { name: '検証' })
const endpoint = `${P}/environments/${env.id}/endpoints/${system.id}`
await call('PUT', `${P}/secrets/pw`, { value: PASSWORD })
await call('PUT', endpoint, { apiBaseUrl: 'http://demo:3000', maxConcurrency: 2, allowSensitive: true, enabled: true }, version(0))
check('画面の「疎通確認」と同じ確認で、playwright-api につながる', (await call('POST', `${endpoint}/check`)).ok)
await call('PUT', `${endpoint}/builds`, { system: 'demo-1.0', db: 'seed' })
await call('POST', `${endpoint}/sync`)
const operations = (await call('GET', `${P}/operations`)).items
check('操作を取り込む', operations.length >= 2, operations.map((o) => o.externalId))
const op = (name) => operations.find((o) => o.externalId === name).id
await call('PUT', `${P}/environments/${env.id}/values/pw`, { secretName: 'pw' }, version(0))

const ref = (path) => ({ from: 'ref', path })
const text = (v) => ({ k: 'text', v })
const column = (key, type, role = 'input') => ({ key, title: key, type, role, required: false, sensitive: false })
const eq = (name, actual, expected) => ({ name, enabled: true, rule: { op: 'eq', actual: ref(actual), expected: ref(expected) } })
const spec = async (kind, code, columns, steps) => {
  const { id: specId } = await call('POST', `${P}/specs`, { kind, folderId: null, code, name: code })
  await call('PUT', `${P}/specs/${specId}/definition`, { columns, steps }, version(1))
  return specId
}
const columns = [column('email', 'text'), column('min', 'number'), column('user', 'text', 'expected'), column('count', 'number', 'expected')]
const signIn = { key: 'login', name: 'ログイン', kind: 'operation', operationId: op('login'), inputs: { email: ref('input.email'), password: ref('env.pw') }, assertions: [eq('利用者名', 'steps.login.userName', 'expected.user')] }
const products = { key: 'products', name: '商品照会', kind: 'operation', operationId: op('products'), inputs: { minPrice: ref('input.min') }, assertions: [eq('件数', 'steps.products.rowCount', 'expected.count')] }
const integration = await spec('integration', 'IT-REAL', columns, [signIn, products])
const scenario = await spec('scenario', 'SC-REAL', columns, [signIn, { key: 'look', name: '画面を確かめる', kind: 'manual', assertions: [], instruction: '商品の一覧を見る', requireComment: false }, products])
const good = { email: text('user@example.com'), min: { k: 'number', v: '400' }, user: text('テストユーザー'), count: { k: 'number', v: '2' } }
const cases = async (specId, list) => {
  const creates = list.map((values) => ({ id: randomUUID(), values }))
  await call('POST', `${P}/specs/${specId}/cases/batchUpdate`, { creates: creates.map((c, i) => ({ ...c, afterId: creates[i - 1]?.id ?? null })) }, { 'idempotency-key': randomUUID() })
  return creates.map((c) => c.id)
}
const start = async (specId, caseIds) => (await call('POST', `${P}/batches`, { specId, environmentId: env.id, caseIds }, { 'idempotency-key': randomUUID() })).batchId
const batch = async (batchId) => (await call('GET', `${P}/batches?id=${batchId}`)).items[0]
const attempts = async (batchId) => (await call('GET', `${P}/batches/${batchId}/attempts`)).items
const attempt = (a) => call('GET', `${P}/attempts/${a.id}`)
const finish = async (batchId, seconds) => { await until('実行の終了', async () => { const b = await batch(batchId); return b.finished + b.needsAttention === b.total }, seconds); return batch(batchId) }

const first = await start(integration, await cases(integration, [good, { ...good, count: { k: 'number', v: '9' } }, { ...good, email: text('other@example.com') }]))
const verdicts = (await finish(first)).verdicts
check('合格・不合格・エラーを判定する', verdicts.PASS === 1 && verdicts.FAIL === 1 && verdicts.ERROR === 1, verdicts)
let detail
await until('証跡の取り込み', async () => { detail = await Promise.all((await attempts(first)).map(attempt)); return detail.every((a) => a.steps.every((s) => s.artifacts.every((f) => f.status !== 'pending'))) })
const images = detail.flatMap((a) => a.steps.flatMap((s) => s.artifacts)).filter((f) => f.contentType === 'image/png' && f.status === 'available')
const image = await raw('GET', `${P}/artifacts/${images[0]?.id}/content`)
check('証跡の画像を、画面から開ける', images.length >= 2 && image.status === 200 && Buffer.from(await image.arrayBuffer()).subarray(1, 4).toString() === 'PNG', `${images.length}件`)
check('送った時点の版が、結果に残る', detail.every((a) => a.steps[0].builds.system === 'demo-1.0'))

const flow = await start(scenario, await cases(scenario, [good]))
await until('人の確認待ち', async () => (await batch(flow)).total === 1 && (await attempt((await attempts(flow))[0])).steps.some((s) => s.key === 'look' && s.status === 'WAITING'))
const waiting = (await attempt((await attempts(flow))[0])).steps.find((s) => s.key === 'look')
await call('POST', `${P}/wait-conditions/${waiting.waits[0].id}/confirm`, { result: 'ok' })
check('業務シナリオが、人の確認をはさんで最後まで進む', (await finish(flow)).verdicts.PASS === 1)

// 業務日付を画面の操作で知る。デモには日付を返す操作がないため、最後まで動いて結果を読むところまでを確かめる
const operation = async (name) => (await call('GET', `${P}/operations`)).items.find((o) => o.externalId === name)
const byScreen = async (name, inputs, valuePath) => {
  const o = await operation(name)
  await call('PATCH', `${P}/operations/${o.id}`, { sideEffect: 'read' }, version(o.version))
  await call('PUT', `${P}/environments/${env.id}/state/source?kind=business_date&key=`, { operationId: o.id, inputs, valuePath, successValue: '' }, version(0))
  let r
  const seen = new Set()
  await until('画面の操作', async () => { r = await call('POST', `${P}/environments/${env.id}/state/refresh`, { kind: 'business_date' }); seen.add(r.state); return r.state !== 'pending' })
  await call('DELETE', `${P}/environments/${env.id}/state/source?kind=business_date&key=`, undefined, version(1))
  await call('PATCH', `${P}/operations/${o.id}`, { sideEffect: 'unclassified' }, version(o.version + 1))
  return { ...r, waited: seen.has('pending') }
}
const look = await byScreen('login', { email: { from: 'const', value: good.email }, password: ref('env.pw') }, 'userName')
check('画面の操作で状態を調べ、結果を読む。日付でなければ、そう示す', look.waited && look.state === 'unknown' && look.reason.includes('日付として読めません'), look.reason)

// Worker を実行中に異常終了させる。自動で起動し直し、送った実行を二重に送らずに引き継ぐ
const runs = () => Number(docker('exec', `${project}-engine-demo-api-1`, 'sh', '-c', 'ls -d /app/runs/*/ | wc -l'))
const kill = (name) => { const pid = docker('inspect', '-f', '{{.State.Pid}}', name).trim(); try { process.kill(Number(pid), 'SIGKILL') } catch { execFileSync('sudo', ['-n', 'kill', '-9', pid]) } }
const before = runs()
const many = await start(integration, await cases(integration, Array.from({ length: 12 }, () => good)))
await until('実行の開始', async () => (await attempts(many)).some((a) => a.status === 'RUNNING'))
kill(`${project}-worker-1`)
const resumed = await finish(many, 90)
check('Worker が異常終了しても、自動で引き継いで全件が終わる', resumed.verdicts.PASS === 12 && resumed.needsAttention === 0, resumed.verdicts)
check('同じ操作を二重に実行しない', runs() - before === 12, `${runs() - before}回`)

// playwright-api が実行中に異常終了したら、更新したかどうかを人に確かめてもらう
const lost = await start(integration, await cases(integration, [good, good]))
await until('実行の開始', async () => (await attempts(lost)).some((a) => a.status === 'RUNNING'))
kill(`${project}-engine-demo-api-1`)
const after = await finish(lost, 120)
check('playwright-api が異常終了したら、合格にせず、結果の確認を求めるかエラーにする', after.total === 2 && (after.needsAttention + (after.verdicts.ERROR ?? 0)) >= 1, { 確認待ち: after.needsAttention, ...after.verdicts })

// 秘密値が、DB・証跡・ログのどこにも残らない
const dump = docker('exec', `${project}-db-1`, 'pg_dump', '-U', 'postgres', '-d', 'pws')
const logs = ['web', 'worker', 'proxy'].map((c) => execFileSync('sh', ['-c', `docker logs ${project}-${c}-1 2>&1`], { encoding: 'utf8', maxBuffer: 1 << 28 })).join('')
const stored = docker('exec', `${project}-worker-1`, 'sh', '-c', `grep -rl '${PASSWORD}' /var/lib/pws/artifacts | wc -l`).trim()
check('パスワードを平文で残さない（DB・証跡・ログ）', dump.length > 10_000 && !dump.includes(PASSWORD) && !logs.includes(PASSWORD) && stored === '0')
// 対象システムへは、playwright-api だけが届く
const reach = (from, host, port) => docker('exec', from, 'node', '-e', `const s=require('net').connect({host:'${host}',port:${port},timeout:3000});s.on('connect',()=>{console.log('yes');process.exit()}).on('timeout',()=>{console.log('no');process.exit()}).on('error',()=>{console.log('no');process.exit()})`).trim()
const paths = { 'worker→対象': reach(`${project}-worker-1`, 'target', 4321), 'web→対象': reach(`${project}-web-1`, 'target', 4321), 'playwright-api→対象': reach(`${project}-engine-demo-api-1`, 'target', 4321), 'playwright-api→本システムのDB': reach(`${project}-engine-demo-api-1`, 'db', 5432) }
check('通信の経路が、決めたとおりに限られる', paths['worker→対象'] === 'no' && paths['web→対象'] === 'no' && paths['playwright-api→対象'] === 'yes' && paths['playwright-api→本システムのDB'] === 'no', paths)

if (failures > 0) { console.error(`NG が ${failures} 件あります`); process.exit(1) }
