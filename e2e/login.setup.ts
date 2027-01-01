import { expect, test } from '@playwright/test'

for (const [name, display] of [['tester', '試験 花子'], ['layout', '配置 次郎'], ['partner', '同僚 三郎'], ['setup', '設定 四郎'], ['scenario', '業務 五郎']] as const) {
  test(`試験用の利用者 ${name} でログインする`, async ({ page }) => {
    await page.goto('/')
    await page.getByLabel('このシステムのアカウント').check()
    await page.getByLabel('利用者名').fill(name)
    await page.getByLabel('パスワード').fill('e2e password 123')
    await page.getByRole('button', { name: 'ログイン' }).click()
    await expect(page.getByText(display)).toBeVisible()
    await page.context().storageState({ path: `test-results/.auth/${name}.json` })
  })
}
