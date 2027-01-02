import { fork, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { caller, type Load, login, type Session, type Times } from './perf-client.js'

/**
 * 性能目標(Q-09)の計測。画面試験用のサーバー(受注登録 10,000件)を起動し、画面と30人の同時利用を測る。
 * 先に npm run build が必要。画面試験とは専用DBを共有するため、同時には実行しない。
 */
const PORT = 4273
/** 動いている本番構成を測るときの URL。データは pws_e2e の写しとする（docs/test-plan.md） */
const base = process.env.PERF_URL ?? `http://localhost:${PORT}`
if (!process.env.PERF_URL) {
  const server = spawn(process.execPath, ['--import', 'tsx', '--conditions=development', fileURLToPath(new URL('../apps/server/scripts/e2e-server.ts', import.meta.url))], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'ignore', 'inherit'] })
  process.on('exit', () => server.kill())
}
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
// 試すための自己署名の証明書。API の呼出しは NODE_EXTRA_CA_CERTS で確かめる
const context = await browser.newContext({ ignoreHTTPSErrors: !!process.env.PERF_URL, viewport: { width: 1920, height: 960 }, permissions: ['clipboard-read', 'clipboard-write'] })
const page = await context.newPage()
page.setDefaultTimeout(10_000)
await page.goto(base)
await page.getByLabel('利用者名').or(page.getByLabel('このシステムのアカウント')).first().waitFor()
// 社内の認証を使う構成だけ、選択肢が出る
if (await page.getByLabel('このシステムのアカウント').count() > 0) await page.getByLabel('このシステムのアカウント').check()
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
// 1つの処理で30人分を受け取ると、受け取る側の順番待ちまで測ってしまうため、10人ずつに分ける
const sessions: Session[] = []
// 同じ利用者で同時に試すと、総当たりの防止に掛かる
for (let i = 0; i < 30; i++) sessions.push(await login(base))
const call = caller(base, sessions[0]!)
const me = await call<{ projects: { id: string; code: string }[] }>('GET', '/me')
const project = `/projects/${me.projects.find((p) => p.code === 'SALES')!.id}`
const { items: specs } = await call<{ items: { id: string; code: string }[] }>('GET', `${project}/specs?kind=integration`)
const spec = `${project}/specs/${specs.find((x) => x.code === 'IT-ORD-01')!.id}`
const all = (await call<{ items: { id: string }[] }>('POST', `${spec}/cases/query`, {})).items.map((i) => i.id)
// 一覧や集計。データが増えても遅くならないことを、1人で測る
for (const [name, path] of [['実行の一覧', '/batches?limit=50'], ['失敗のある実行', '/batches?limit=50&failed=true'], ['仕様名と期間での絞り込み', '/batches?limit=50&q=IT-ORD&from=2026-01-01'], ['対応が必要なもの', '/attention'], ['本日の予定', '/schedule'], ['監査の一覧', '/audit?limit=100'], ['監査の絞り込み', '/audit?limit=100&action=spec.create'], ['仕様の一覧', '/specs?kind=integration']] as const) {
  const list: number[] = []
  for (let i = 0; i < 5; i++) list.push(await timed(() => call('GET', project + path)))
  report(name, median(list), 1000)
}
const parts = await Promise.all([0, 10, 20].map((first) => new Promise<Times>((ok, ng) => {
  const child = fork(fileURLToPath(new URL('./perf-load.ts', import.meta.url)), { execArgv: ['--import', 'tsx', '--conditions=development'] })
  child.once('message', (m) => { ok(m as Times); child.kill() }).once('exit', () => ng(new Error('測定の処理が途中で終わりました')))
  child.send({ base, spec, all, first, sessions: sessions.slice(first, first + 10) } satisfies Load)
})))
const times: Times = { save: parts.flatMap((p) => p.save), states: parts.flatMap((p) => p.states), open: parts.flatMap((p) => p.open) }
const line = (l: number[]): string => ` 中央 ${Math.round(median(l))} ms・${l.length}回`
report('30人同時: 100行の保存（95%）', pct(times.save, 0.95), 1000, line(times.save))
report('30人同時: 10,000件の表の取得（95%）', pct(times.open, 0.95), 2000, line(times.open))
report('30人同時: 10,000件の結果の取り直し（95%）', pct(times.states, 0.95), 1000, line(times.states))
process.exit(failed ? 1 : 0)
