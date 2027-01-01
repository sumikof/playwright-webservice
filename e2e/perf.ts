import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

/**
 * 性能目標(Q-09)の計測。画面試験用のサーバー(受注登録 10,000件)を起動し、画面と30人の同時利用を測る。
 * 先に npm run build が必要。画面試験とは専用DBを共有するため、同時には実行しない。
 */
const PORT = 4273
const base = `http://localhost:${PORT}`
const server = spawn(process.execPath, ['--import', 'tsx', '--conditions=development', fileURLToPath(new URL('../apps/server/scripts/e2e-server.ts', import.meta.url))], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'ignore', 'inherit'] })
process.on('exit', () => server.kill())
while (!(await fetch(`${base}/readyz`).then((r) => r.ok, () => false))) await new Promise((r) => setTimeout(r, 200))

let failed = false
const report = (name: string, value: number, limit: number, note = ''): void => {
  if (value > limit) failed = true
  console.log(`${value <= limit ? '○' : '✗'} ${name}: ${Math.round(value).toLocaleString()} ms（目標 ${limit.toLocaleString()} ms）${note}`)
}
const pct = (list: number[], p: number): number => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] ?? NaN
const median = (list: number[]): number => pct(list, 0.5)

// ---- 画面 ----
const executablePath = process.env.PW_CHROMIUM
const browser = await chromium.launch(executablePath ? { executablePath } : {})
const context = await browser.newContext({ viewport: { width: 1920, height: 960 }, permissions: ['clipboard-read', 'clipboard-write'] })
const page = await context.newPage()
page.setDefaultTimeout(10_000)
await page.goto(base)
await page.getByLabel('このシステムのアカウント').check()
await page.getByLabel('利用者名').fill('tester')
await page.getByLabel('パスワード').fill('e2e password 123')
await page.getByRole('button', { name: 'ログイン' }).click()
await page.getByRole('link', { name: '結合テスト' }).click()
const tree = page.getByRole('treeitem', { name: /受注登録/ })
const total = page.getByText('10,000件', { exact: true })
const cell = (row: number, col: string) => page.locator(`[role=row][aria-rowindex="${row + 1}"] [data-col="${col}"]`)
const timed = async (work: () => Promise<unknown>): Promise<number> => { const t = performance.now(); await work(); return performance.now() - t }

const [first, open]: [number[], number[]] = [[], []]
for (let i = 0; i < 5; i++) {
  await page.goto(`${base}/#integration`)
  await page.reload()
  await tree.waitFor()
  const t = performance.now()
  await tree.click()
  await cell(1, 'code').getByText('Q00001').waitFor()
  first.push(performance.now() - t)
  await total.waitFor()
  open.push(performance.now() - t)
}
report('10,000件の表を開く（最後の行まで）', median(open), 2000, ` 先頭の表示 ${Math.round(median(first))} ms`)

await cell(1, 'code').click()
// 操作から画面に描かれるまでを、ブラウザーの中で測る
const frames = await page.evaluate(async () => {
  const el = [...document.querySelectorAll('[role=grid], [role=grid] *')].find((e) => e.scrollHeight > e.clientHeight + 10_000)!
  const out: number[] = []
  let last = await new Promise<number>(requestAnimationFrame)
  for (let i = 0; i < 300; i++) {
    el.scrollTop += 700
    const now = await new Promise<number>(requestAnimationFrame)
    out.push(now - last)
    last = now
  }
  el.scrollTop = 0
  return out
})
// 画面の更新は 16.7 ms 刻みのため、33 ms は2コマ(33.3 ms)までを指す
report('スクロールのコマ間隔（95%）', pct(frames, 0.95), 34)

const rows = Array.from({ length: 100 }, (_, i) => [`C${i}`, `P-${i}`, String(i)].join('\t')).join('\r\n')
const [paste, save, search]: [number[], number[], number[]] = [[], [], []]
for (let i = 0; i < 5; i++) {
  await page.evaluate((t) => navigator.clipboard.writeText(t), rows.replaceAll('P-', `P${i}-`))
  await cell(1, 'customer').click()
  paste.push(await timed(async () => { await page.keyboard.press('Control+v'); await cell(1, 'customer').getByText('C0', { exact: true }).waitFor(); await page.getByText('100行 × 3列を貼り付けました').waitFor() }))
  save.push(await timed(async () => { await page.getByRole('button', { name: '保存（100件）' }).click(); await page.getByText('100件を保存しました').waitFor() }))
}
report('100行の貼り付け', median(paste), 500)
report('100行の保存（画面の表示まで）', median(save), 1000)
for (const q of ['Q09999', 'Q05000', 'Q07777']) {
  search.push(await timed(async () => { await page.getByLabel('受注登録を検索').fill(q); await cell(1, 'code').getByText(q).waitFor() }))
}
report('10,000件の検索', median(search), 1000)
await browser.close()

// ---- 30人の同時利用: 3分の1が保存を続け、全員が結果の取り直しと、ときどき表の開き直しをする ----
type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>
const login = async (): Promise<Call> => {
  const res = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ loginName: 'tester', password: 'e2e password 123' }) })
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!
  const { csrfToken } = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as { csrfToken: string }
  return async <T>(method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v1${path}`, { method, headers: { cookie, origin: base, 'x-csrf-token': csrfToken, 'idempotency-key': randomUUID(), ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) })
    if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${await r.text()}`)
    return await r.json() as T
  }
}
// 同じ利用者で同時に試すと、総当たりの防止に掛かる
const users: Call[] = []
for (let i = 0; i < 30; i++) users.push(await login())
const me = await users[0]!<{ projects: { id: string; code: string }[] }>('GET', '/me')
const project = `/projects/${me.projects.find((p) => p.code === 'SALES')!.id}`
const { items: specs } = await users[0]!<{ items: { id: string; caseCount: number }[] }>('GET', `${project}/specs?kind=integration`)
const spec = `${project}/specs/${specs.find((x) => x.caseCount === 10_000)!.id}`
const all = (await users[0]!<{ items: { id: string }[] }>('POST', `${spec}/cases/query`, {})).items.map((i) => i.id)
const times = { save: [] as number[], states: [] as number[], open: [] as number[] }
const until = performance.now() + 20_000
await Promise.all(users.map(async (call, u) => {
  const mine = all.slice(u * 100, (u + 1) * 100)
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms * (0.5 + Math.random())))
  await pause(1000)
  for (let n = 0; performance.now() < until; n++) {
    if (u % 3 === 0) {
      const { items } = await call<{ items: { id: string; version: number }[] }>('POST', `${spec}/cases/batchGet`, { ids: mine })
      times.save.push(await timed(() => call('POST', `${spec}/cases/batchUpdate`, { updates: items.map((c) => ({ id: c.id, version: c.version, note: `${u}-${n}`, values: {} })) })))
    }
    times.states.push(await timed(() => call('POST', `${spec}/cases/query`, {})))
    if (n % 5 === u % 5) {
      times.open.push(await timed(async () => {
        await call('POST', `${spec}/cases/query`, {})
        for (let i = 0; i < 10; i += 3) await Promise.all([0, 1, 2].filter((k) => i + k < 10).map((k) => call('POST', `${spec}/cases/batchGet`, { ids: all.slice((i + k) * 1000, (i + k + 1) * 1000) })))
      }))
    }
    await pause(2000)
  }
}))
const line = (l: number[]): string => ` 中央 ${Math.round(median(l))} ms・${l.length}回`
report('30人同時: 100行の保存（95%）', pct(times.save, 0.95), 1000, line(times.save))
report('30人同時: 10,000件の表の取得（95%）', pct(times.open, 0.95), 2000, line(times.open))
report('30人同時: 10,000件の結果の取り直し（95%）', pct(times.states, 0.95), 1000, line(times.states))
process.exit(failed ? 1 : 0)
