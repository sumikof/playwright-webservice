import { expect, type Locator, type Page, test } from '@playwright/test'

test.describe.configure({ mode: 'serial' })
const cell = (page: Page, rowNo: number, col: string): Locator => page.locator(`[role=row][aria-rowindex="${rowNo + 1}"] [data-col="${col}"]`)
const paste = (page: Page, text: string): Promise<void> => page.evaluate((t) => {
  const data = new DataTransfer()
  data.setData('text/plain', t)
  document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}, text)

test('要求と観点をExcelから貼り付け、ケースと結び付ける', async ({ page }) => {
  await page.goto('/#asset/quality')
  await page.getByRole('option', { name: '要求', exact: true }).click()
  await page.getByRole('button', { name: '行追加', exact: true }).click()
  await cell(page, 1, 'code').click()
  await paste(page, 'R-1\t受注を登録できる\t\nR-1-1\t数量の上限を確かめる\tR-1')
  await page.getByRole('button', { name: /^保存/ }).click()
  await expect(cell(page, 2, 'parent')).toHaveText('R-1')
  // 保存中もボタンは押せないため、終わったことを文言で確かめる
  await expect(page.getByText('2件を保存しました')).toBeVisible()

  await page.getByRole('option', { name: '観点', exact: true }).click()
  await page.getByRole('button', { name: '行追加', exact: true }).click()
  await cell(page, 1, 'code').click()
  await paste(page, 'V-1\t数量が上限のとき登録できる\nV-2\t数量が上限を超えるとき登録できない')
  await cell(page, 1, 'requirement').click()
  await paste(page, 'R-1-1')
  await page.getByRole('button', { name: /^保存/ }).click()
  // 保存中もボタンは押せないため、終わったことを文言で確かめる
  await expect(page.getByText('2件を保存しました')).toBeVisible()
  await expect(cell(page, 1, 'cases')).toHaveText('なし')

  await page.goto('/#integration')
  await page.getByRole('treeitem', { name: /受注の実行/ }).click()
  await cell(page, 1, 'code').click()
  await page.getByRole('button', { name: '観点…' }).click()
  const dialog = page.getByRole('dialog', { name: '観点の結び付け' })
  await dialog.getByLabel(/V-1/).check()
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
  await dialog.getByRole('button', { name: '反映する' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('V-1 数量が上限のとき登録できる')).toBeVisible()

  await page.goto('/#asset/quality')
  await expect(cell(page, 1, 'cases')).toHaveText('1')
  await cell(page, 1, 'code').click()
  await expect(page.getByRole('region', { name: '結び付いたケース' })).toContainText('R001')
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '2.png') })
})
