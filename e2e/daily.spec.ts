import { expect, type Page, test } from '@playwright/test'
import pg from 'pg'

const sql = async (text: string): Promise<void> => {
  const db = new pg.Client(Object.assign(new URL(process.env.DATABASE_URL ?? 'postgres://pws:pws@localhost:5432/pws_dev'), { pathname: '/pws_e2e' }).href)
  await db.connect()
  await db.query(text).finally(() => db.end())
}

test.use({ storageState: 'test-results/.auth/partner.json' })
/** 画面と同じ権限で、準備に必要なものをAPIで作る */
const client = async (page: Page) => {
  const me = await (await page.request.get('/api/v1/me')).json() as { csrfToken: string; user?: { id: string }; projects: { id: string; code: string }[] }
  const base = `/api/v1/projects/${me.projects.find((p) => p.code === 'SALES')!.id}`
  const call = async (method: string, path: string, data?: object, headers: Record<string, string> = {}) => {
    const res = await page.request.fetch(base + path, { method, headers: { 'x-csrf-token': me.csrfToken, origin: 'http://localhost:4173', ...headers }, ...(data && { data }) })
    expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300)
    return res.status() === 204 ? undefined : res.json()
  }
  return { call }
}

test('本日の予定を、自分の担当で絞り込み、計画へ移る', async ({ page }) => {
  await page.goto('/')
  const { call } = await client(page)
  const spec = (await call('GET', '/specs?kind=integration')).items.find((s: { code: string }) => s.code === 'IT-RUN')
  const environmentId = (await call('GET', '/environments')).items[0].id
  const [mine, other] = (await call('POST', `/specs/${spec.id}/cases/query`, {})).items.slice(-2).map((c: { id: string }) => c.id)
  const plan = (await call('POST', '/plans', { code: 'DAILY', name: '本日の試験', environmentId, targetBuild: null, startsOn: null, endsOn: null })).id
  await call('POST', `/plans/${plan}/items/batchUpdate`, { addCaseIds: [mine, other] })
  const people = (await call('GET', '/assignees')).items as { id: string; name: string }[]
  const who = (name: string): string => people.find((p) => p.name === name)!.id
  await call('POST', `/plans/${plan}/items/schedule`, { caseIds: [mine], assigneeId: who('同僚 三郎'), plannedOn: '2026-01-05' })
  await call('POST', `/plans/${plan}/items/schedule`, { caseIds: [other], assigneeId: who('配置 次郎'), plannedOn: '2026-01-06' })
  await call('POST', `/plans/${plan}/freeze`, undefined, { 'if-match': `"${(await call('GET', `/plans/${plan}`)).version}"` })

  await page.reload()
  await page.getByRole('tab', { name: /本日の予定/ }).click()
  const rows = page.getByRole('table', { name: '本日の予定' }).getByRole('row').filter({ hasText: '本日の試験' })
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('（超過）')
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/today.png` })
  await page.getByLabel('自分の担当だけ').check()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('同僚 三郎')
  await rows.getByRole('link', { name: '本日の試験' }).click()
  await expect(page).toHaveURL(new RegExp(`#plan/${plan}`))
})

test('実行の一覧を絞り込み、古いものまで続けて読める', async ({ page }) => {
  await page.goto('/')
  const { call } = await client(page)
  const spec = (await call('GET', '/specs?kind=integration')).items.find((s: { code: string }) => s.code === 'IT-PHONE')
  const environmentId = (await call('GET', '/environments')).items[0].id
  const caseId = (await call('POST', `/specs/${spec.id}/cases/query`, {})).items[1].id
  const { batchId } = await call('POST', '/batches', { specId: spec.id, environmentId, caseIds: [caseId] }, { 'idempotency-key': `daily-${Date.now()}` })
  await expect.poll(async () => (await call('GET', `/batches?id=${batchId}`)).items[0].finished).toBe(1)
  // 一覧の続きを確かめるため、同じ内容の過去の実行を51件複製する
  await sql(`with copied as (insert into run_batch (project_id, environment_id, requested_by, idempotency_key, created_at) select project_id, environment_id, requested_by, 'copy-' || g, created_at - make_interval(mins => g) from run_batch, generate_series(1, 51) g where id = '${batchId}' returning id, idempotency_key)
    insert into execution_attempt (batch_id, attempt_no, project_id, execution_id, status, verdict, started_at, finished_at, requested_by, spec_revision_id, case_revision_id) select c.id, 100 + substr(c.idempotency_key, 6)::int, project_id, execution_id, status, verdict, started_at, finished_at, requested_by, spec_revision_id, case_revision_id from execution_attempt a, copied c where a.batch_id = '${batchId}'`)
  await page.goto('/#result')
  const list = page.getByRole('navigation', { name: '実行の一覧' })
  await list.getByLabel('自分の実行').check()
  await list.getByLabel('仕様で絞り込む').fill('it-phone')
  await expect(list.getByRole('button', { name: /スマートフォンで確かめる実行/ })).toHaveCount(50)
  await list.getByRole('button', { name: 'さらに表示' }).click()
  await expect(list.getByRole('button', { name: /スマートフォンで確かめる実行/ })).toHaveCount(52)
  await expect(list.getByRole('button', { name: 'さらに表示' })).toHaveCount(0)
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/results.png` })
  await list.getByLabel('この日まで').fill('2026-01-01')
  await expect(list.getByText('条件に合う実行がありません')).toBeVisible()
  await list.getByRole('button', { name: '解除' }).click()
  await expect(list.getByLabel('仕様で絞り込む')).toHaveValue('')
})

test('仕様にタグを付けて絞り込み、以前の版の内容を確かめられる', async ({ page }) => {
  await page.goto('/')
  const { call } = await client(page)
  const id = (await call('POST', '/specs', { kind: 'integration', folderId: null, code: 'IT-TAG', name: 'タグの試験' })).id
  await call('PUT', `/specs/${id}/definition`, { columns: [{ key: 'qty', title: '数量', role: 'input', type: 'number', required: true, sensitive: false }], steps: [{ key: 'v', name: '確かめる', kind: 'verify', assertions: [{ name: '上限', enabled: true, rule: { op: 'lte', actual: { from: 'ref', path: 'input.qty' }, expected: { from: 'const', value: { k: 'number', v: '99' } } } }] }] }, { 'if-match': '"1"' })
  await page.goto('/#integration')
  await page.reload()
  await page.getByRole('button', { name: 'タグの試験の設定' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('タグ').fill('回帰、重要')
  await dialog.getByRole('button', { name: '変更する' }).click()
  const filter = page.getByLabel('タグで絞り込む')
  await filter.selectOption('回帰')
  await expect(page.getByRole('treeitem', { name: /受注の実行/ })).toHaveCount(0)
  await page.getByRole('treeitem', { name: /タグの試験/ }).click()
  await page.getByRole('tab', { name: '版の履歴' }).click()
  await page.getByRole('button', { name: '版2の内容' }).click()
  await expect(page.getByText(/上限.*\{input\.qty\}.*99/)).toBeVisible()
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/revision.png` })
})
