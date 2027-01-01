import { devices, expect, test } from '@playwright/test'

const { defaultBrowserType: _, ...phone } = devices['Pixel 7']
test.use({ ...phone, storageState: 'test-results/.auth/tester.json' })

test('スマートフォンで、計画の進捗と、失敗したケースの結果を確かめる', async ({ page }) => {
  const shot = (name: string) => process.env.SHOT && page.screenshot({ path: `${process.env.SHOT}/phone-${name}.png` })
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.goto('/')
  const menu = page.getByRole('navigation', { name: 'メインメニュー' })
  await expect(page.getByRole('heading', { name: /対応が必要/ })).toBeVisible()
  await fits()
  // 実行は画面からできないため、API で始める
  const { base, plan } = await page.evaluate(async () => {
    const me = await (await fetch('/api/v1/me')).json()
    const project = me.projects.find((p: { code: string }) => p.code === 'SALES')
    const base = `/api/v1/projects/${project.id}`
    const send = async (path: string, body: unknown, more = {}) => (await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': me.csrfToken, ...more }, body: JSON.stringify(body) })).json()
    const list = async (path: string) => (await (await fetch(base + path)).json()).items
    const spec = (await list('/specs?kind=integration')).find((s: { code: string }) => s.code === 'IT-PHONE')
    const cases = (await send(`/specs/${spec.id}/cases/query`, {})).items.map((c: { id: string }) => c.id)
    const plan = (await send('/plans', { code: 'PHONE', name: '外から見る計画', environmentId: (await list('/environments'))[0].id, targetBuild: null, startsOn: null, endsOn: null })).id
    await send(`/plans/${plan}/items/batchUpdate`, { addCaseIds: cases, addSpecIds: [], addSuiteIds: [], removeCaseIds: [] })
    await send(`/plans/${plan}/freeze`, undefined, { 'if-match': '"1"' })
    await send(`/plans/${plan}/run`, { caseIds: cases, fresh: false }, { 'idempotency-key': crypto.randomUUID() })
    return { base, plan }
  })
  expect(base + plan).toBeTruthy()

  await menu.getByRole('link', { name: 'テスト計画' }).click()
  await page.getByRole('list', { name: 'テスト計画' }).getByRole('link', { name: /外から見る計画/ }).click()
  await expect(page.getByRole('group', { name: '進捗の集計' })).toContainText('100%')
  await expect(page.getByRole('group', { name: '進捗の集計' })).toContainText('1 / 2件')
  await fits()
  await shot('progress')
  await page.getByRole('tab', { name: 'ケース' }).click()
  const failed = page.getByRole('list', { name: 'ケース' }).getByRole('listitem')
  await expect(failed).toHaveCount(1)
  await shot('cases')
  await failed.getByRole('link').click()
  await expect(page.getByRole('tab', { name: /証跡/ })).toBeVisible()
  await expect(page.locator('.result')).toContainText('画面が見つかりません')
  await fits()
  await shot('result')
  await page.goBack()
  await expect(page.getByRole('tab', { name: '進捗' })).toBeVisible()
  await menu.getByRole('link', { name: '実行結果' }).click()
  await expect(page.getByRole('list', { name: '実行の一覧' }).getByRole('listitem').first()).toBeVisible()
  await fits()
})
