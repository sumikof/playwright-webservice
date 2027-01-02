import { expect, type Locator, type Page, test } from '@playwright/test'

/** rowNo は1始まりの表示行番号 */
const cell = (page: Page, rowNo: number, col: string): Locator =>
  page.locator(`[role=row][aria-rowindex="${rowNo + 1}"] [data-col="${col}"]`)

// 個人設定はサーバーに保存されるため、他の試験と利用者を分ける
test.use({ storageState: 'test-results/.auth/layout.json' })
// 3つとも同じ利用者の表示設定を書き換えるため、同時に走らせない
test.describe.configure({ mode: 'default' })

test.beforeEach(async ({ page }) => {
  await page.goto('/#integration')
  await page.getByRole('treeitem', { name: /受注登録/ }).click()
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
  await expect(page.getByText('10,000件', { exact: true })).toBeVisible()
})

test('列の固定・非表示とペインの折りたたみを保存する', async ({ page }) => {
  await page.getByRole('button', { name: '表示する列…' }).click()
  const item = page.getByRole('dialog', { name: '列の設定' }).getByRole('listitem')
  await item.filter({ hasText: '数量' }).first().getByRole('button', { name: '固定' }).click()
  await item.filter({ hasText: '観点' }).getByRole('checkbox').uncheck()
  await page.getByRole('group', { name: 'ペインの表示' }).getByRole('button', { name: '結果' }).click()
  await page.reload()
  await expect(cell(page, 1, 'qty')).toBeVisible()
  await expect(cell(page, 1, 'view')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '実行結果と証跡' })).toHaveCount(0)
  const frozen = page.locator('[role=row][aria-rowindex="2"] .g-frozen')
  await expect(frozen.locator('[data-col="qty"]')).toBeVisible()
})

test('設定を変えた直後に読み込み直して、保存が間に合わなくても、変えた配置のままにする', async ({ page }) => {
  await expect(cell(page, 1, 'name')).toBeVisible()
  await page.route('**/api/v1/me/preferences/**', (route) => route.abort())
  const lost = page.waitForEvent('requestfailed', (r) => r.url().includes('/me/preferences/'))
  await page.getByRole('button', { name: '表示する列…' }).click()
  await page.getByRole('dialog', { name: '列の設定' }).getByRole('listitem').filter({ hasText: '名称' }).getByRole('checkbox').uncheck()
  await lost
  await page.reload()
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
  await expect(cell(page, 1, 'name')).toHaveCount(0)
  // 読み込み直した後に、サーバーへ保存し直す
  const sent = page.waitForResponse((r) => r.url().includes('/me/preferences/') && r.ok())
  await page.unroute('**/api/v1/me/preferences/**')
  await page.reload()
  await sent
  await expect(cell(page, 1, 'name')).toHaveCount(0)
})


test('最後の1列は非表示にできない', async ({ page }) => {
  await page.getByRole('button', { name: '表示する列…' }).click()
  const boxes = page.getByRole('dialog', { name: '列の設定' }).getByRole('checkbox')
  const n = await boxes.count()
  for (let i = 1; i < n; i++) await boxes.nth(i).uncheck()
  await expect(boxes.first()).toBeDisabled()
  await page.reload()
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
})


test('全画面で表だけを広げ、元の配置に戻せる', async ({ page }) => {
  const toggles = page.getByRole('group', { name: 'ペインの表示' })
  await toggles.getByRole('button', { name: 'ツリー' }).click()
  await toggles.getByRole('button', { name: '全画面' }).click()
  await expect(page.getByRole('complementary')).toHaveCount(0)
  await toggles.getByRole('button', { name: '全画面' }).click()
  await expect(page.getByRole('complementary', { name: '詳細' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'ツリー' })).toHaveCount(0)
})

