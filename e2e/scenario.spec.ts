import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.goto('/#scenario')
})

test('待機理由・取得元と、実施日・業務日付を確認できる', async ({ page }) => {
  const detail = page.getByRole('complementary', { name: '詳細' })
  await expect(detail).toContainText('3条件のうち1件が未成立です')
  await expect(detail).toContainText('最終確認 12/30 21:50')
  await expect(page.getByText('業務日付 2027-02-01（月）')).toBeVisible()
  await expect(page.getByText('実施日 2026-12-29（火）')).toBeVisible()
})

test('前工程の出力を選んで後工程の入力にする', async ({ page }) => {
  await page.getByRole('button', { name: '帳票の目視確認' }).click()
  const select = page.getByLabel('出荷番号')
  // 後の工程や同じ工程の出力は選べない
  await expect(select.getByRole('option')).toHaveText(['ケースの値を使う', '受注登録 の orderId', '出荷入力 の shipId'])
  await select.selectOption({ label: '出荷入力 の shipId' })
  await expect(page.getByText('現在の値: S-0107')).toBeVisible()
})

test('結果不明の工程は、確認するまで先へ進まない', async ({ page }) => {
  await page.getByRole('treeitem', { name: '分割出荷（結果不明あり）' }).click()
  await expect(page.getByText('自動では再送しません')).toBeVisible()
  // 送信結果が不明な間は、出力値も未確定と示す
  await expect(page.getByRole('complementary', { name: '詳細' })).toContainText('未確定')
  const confirm = page.getByRole('button', { name: '登録済みだった（次へ進む）' })
  await expect(confirm).toBeDisabled()
  await page.getByLabel('登録済みの shipId').fill('S-0200')
  await confirm.click()
  await expect(page.getByRole('cell', { name: 'S-0200' })).toBeVisible()
  const flow = page.getByRole('main')
  await expect(flow.getByRole('row', { name: /出荷入力/ })).toContainText('完了')
  await expect(flow.getByRole('row', { name: /会計システム連携/ })).toContainText('開始可能')
})

test('中断は再開でき、取消は再開できない', async ({ page }) => {
  await page.getByRole('button', { name: '中断' }).click()
  await expect(page.getByText('中断中', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '再開' }).click()
  await expect(page.getByText('待機中', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByRole('button', { name: '中断' })).toBeDisabled()
})
