import { expect, type Page, test } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

const login = async (page: Page, name: string, password = 'e2e password 123'): Promise<void> => {
  await page.getByLabel('このシステムのアカウント').check()
  await page.getByLabel('利用者名').fill(name)
  await page.getByLabel('パスワード').fill(password)
  await page.getByRole('button', { name: 'ログイン' }).click()
}

test('誤ったパスワードでは入れず、入力した利用者名は残る', async ({ page }) => {
  await page.goto('/')
  await login(page, 'nobody', 'wrong')
  await expect(page.getByRole('alert')).toContainText('利用者名またはパスワードが違います')
  await expect(page.getByLabel('利用者名')).toHaveValue('nobody')
})

test('管理者が利用者とプロジェクトを作り、所属させ、本人がパスワードを変えて使い始める', async ({ page, browser }) => {
  await page.goto('/#system')
  await login(page, 'admin')
  const users = page.getByRole('region', { name: '利用者' })
  await users.getByLabel('利用者名').fill('sato')
  await users.getByLabel('名前', { exact: true }).fill('佐藤 次郎')
  await users.getByLabel('仮パスワード').fill('short')
  await users.getByRole('button', { name: '追加する' }).click()
  await expect(users.getByText('12文字以上200文字以内で入力してください')).toBeVisible()
  await expect(users.getByLabel('名前', { exact: true })).toHaveValue('佐藤 次郎')
  await users.getByLabel('仮パスワード').fill('temporary password')
  await users.getByRole('button', { name: '追加する' }).click()
  await expect(users.getByRole('cell', { name: 'sato', exact: true })).toBeVisible()

  const projects = page.getByRole('region', { name: 'プロジェクト' })
  await projects.getByLabel('コード').fill('STOCK')
  await projects.getByLabel('名称').fill('在庫管理')
  await projects.getByRole('button', { name: '追加する' }).click()
  await projects.getByRole('row', { name: /STOCK/ }).getByRole('button', { name: '所属' }).click()
  const members = page.getByRole('region', { name: '所属と役割' })
  await members.getByLabel('追加する利用者を検索').fill('佐藤')
  await members.getByRole('button', { name: '設計者として追加' }).click()
  await expect(members.getByLabel('佐藤 次郎の役割')).toHaveValue('designer')

  const other = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()
  await other.goto('/')
  await login(other, 'sato', 'temporary password')
  await expect(other.getByText('最初に、自分だけが知るパスワードへ変更してください')).toBeVisible()
  await other.getByLabel('現在のパスワード').fill('temporary password')
  await other.getByLabel('新しいパスワード').fill('my own long password')
  await other.getByRole('button', { name: '変更する' }).click()
  await expect(other.getByLabel('プロジェクト')).toHaveText('在庫管理')
  await expect(other.getByText('システム管理', { exact: true })).toHaveCount(0)

  // 使用中に無効化されると、次の操作でログインへ戻る
  await users.getByRole('row', { name: /sato/ }).getByRole('button', { name: '無効にする' }).click()
  await expect(users.getByRole('row', { name: /sato/ })).toContainText('有効にする')
  await other.goto('/#settings')
  await other.reload()
  await expect(other.getByRole('button', { name: 'ログイン' })).toBeVisible()
})

test('ログアウトすると、戻っても内容を見られない', async ({ page }) => {
  await page.goto('/')
  await login(page, 'admin')
  await page.getByText('管理 太郎').click()
  await page.getByRole('button', { name: 'ログアウト' }).click()
  await expect(page.getByRole('button', { name: 'ログイン' })).toBeVisible()
  await page.goto('/#system')
  await page.reload()
  await expect(page.getByRole('button', { name: 'ログイン' })).toBeVisible()
})

test('ログアウトに失敗したら、ログアウトしたように見せない', async ({ page }) => {
  await page.goto('/')
  await login(page, 'admin')
  await page.route('**/auth/logout', (r) => r.abort())
  const shown = page.waitForEvent('dialog').then(async (d) => { await d.accept(); return d.message() })
  await page.getByText('管理 太郎').click()
  await page.getByRole('button', { name: 'ログアウト' }).click()
  expect(await shown).toContain('ログアウトできませんでした')
  await expect(page.getByText('管理 太郎')).toBeVisible()
})
