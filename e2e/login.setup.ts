import { expect, test } from '@playwright/test'

test('試験用の利用者でログインする', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('利用者名').fill('tester')
  await page.getByLabel('パスワード').fill('e2e password 123')
  await page.getByRole('button', { name: 'ログイン' }).click()
  await expect(page.getByText('試験 花子')).toBeVisible()
  await page.context().storageState({ path: 'test-results/.auth/tester.json' })
})
