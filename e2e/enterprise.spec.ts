import { expect, type Page, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'

const nobody = { storageState: { cookies: [], origins: [] } }
const login = async (page: Page, name: string, password: string, method: string): Promise<void> => {
  await page.getByLabel(method).check()
  await page.getByLabel('利用者名').fill(name)
  await page.getByLabel('パスワード').fill(password)
  await page.getByRole('button', { name: 'ログイン', exact: true }).click()
}
const admin = async (page: Page, hash = '#system'): Promise<void> => {
  await page.goto(`/${hash}`)
  await login(page, 'admin', 'e2e password 123', 'このシステムのアカウント')
  await expect(page.getByText('管理 太郎').first()).toBeVisible()
}
/** IdP の画面を進める */
const passIdp = async (page: Page, sub: string): Promise<void> => {
  await page.locator('input[name=login]').fill(sub)
  await page.locator('input[name=password]').fill('x')
  await page.locator('button[type=submit]').click()
  await page.getByRole('button', { name: 'Continue' }).click()
}

test.describe('社内の認証', () => {
  test.use(nobody)

  test('初めての人は入れず、管理者が新しい利用者にすると入れる。選んだ方法は次も選ばれている', async ({ page, browser }) => {
    await page.goto('/')
    await login(page, 'ad-yamada', 'wrong', '社内アカウント（AD）')
    await expect(page.getByRole('alert')).toContainText('違います')
    await page.getByLabel('パスワード').fill('ad password')
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('管理者')

    const system = await (await browser.newContext(nobody)).newPage()
    await admin(system)
    const row = system.getByRole('region', { name: '初めてログインした人' }).getByRole('row', { name: /ad-yamada/ })
    await row.getByRole('button', { name: '新しい利用者にする' }).click()
    await expect(row).toHaveCount(0)
    await expect(system.getByRole('region', { name: '利用者', exact: true }).getByRole('row', { name: /社員 ad-yamada/ })).toContainText('社内アカウント（AD）: ad-yamada')

    await page.getByRole('button', { name: 'ログイン', exact: true }).click()
    await expect(page.getByText('所属するプロジェクトがありません')).toBeVisible()
    await page.getByText('社員 ad-yamada').click()
    await expect(page.getByRole('button', { name: 'パスワードの変更' })).toHaveCount(0)
    await page.getByRole('button', { name: 'ログアウト' }).click()
    await expect(page.getByLabel('社内アカウント（AD）')).toBeChecked()
  })

  test('SSOで戻ると、開こうとした画面が開く。既存の利用者に結び付け、グループで所属させる', async ({ page, browser }) => {
    await page.goto('/#plan')
    await page.getByRole('button', { name: '社内SSO で入る' }).click()
    await passIdp(page, 'sso-suzuki')
    await expect(page.getByRole('alert')).toContainText('利用者として登録されていません')
    expect(new URL(page.url()).search).toBe('')

    const system = await (await browser.newContext(nobody)).newPage()
    system.on('dialog', (d) => void d.accept())
    await admin(system)
    const users = system.getByRole('region', { name: '利用者', exact: true })
    await users.getByLabel('利用者名', { exact: true }).fill('suzuki')
    await users.getByLabel('名前', { exact: true }).fill('鈴木 六郎')
    await users.getByLabel('仮パスワード').fill('temporary password')
    await users.getByRole('button', { name: '追加する' }).click()
    await expect(users.getByRole('cell', { name: 'suzuki', exact: true })).toBeVisible()
    const waiting = system.getByRole('region', { name: '初めてログインした人' })
    await waiting.getByRole('row', { name: /suzuki@corp/ }).getByRole('button', { name: '既存の利用者に結び付ける' }).click()
    // 同じ名前の人を候補に出すが、決めるのは管理者
    await expect(waiting.getByLabel('鈴木 六郎 を結び付ける利用者')).toHaveValue('鈴木 六郎（suzuki）')
    await waiting.getByRole('button', { name: '結び付ける', exact: true }).click()
    await expect(users.getByRole('row', { name: /鈴木 六郎/ })).toContainText('社内SSO: suzuki@corp')

    await system.getByRole('region', { name: 'プロジェクト' }).getByRole('row', { name: /ENV/ }).getByRole('button', { name: '所属' }).click()
    const groups = system.getByRole('region', { name: 'グループによる所属' })
    await groups.getByLabel('認証の方法').selectOption({ label: '社内SSO' })
    await groups.getByLabel('グループの名前').fill('qa-team')
    await groups.getByLabel('グループの役割').selectOption({ label: '閲覧者' })
    await groups.getByRole('button', { name: '対応を加える' }).click()
    await expect(groups.getByRole('row', { name: /qa-team/ })).toContainText('閲覧者')
    await expect(system.getByRole('region', { name: '所属と役割' }).getByRole('row', { name: /鈴木 六郎/ })).toContainText('グループ連携')

    await page.getByRole('button', { name: '社内SSO で入る' }).click()
    await expect(page.getByLabel('プロジェクト')).toHaveText('環境設定の試験')
    expect(new URL(page.url()).hash).toBe('#plan')
    await groups.getByRole('button', { name: 'qa-teamの対応を外す' }).click()
    await expect(groups.getByRole('row', { name: /qa-team/ })).toHaveCount(0)
    await page.reload()
    await expect(page.getByText('所属するプロジェクトがありません')).toBeVisible()
    await users.getByRole('button', { name: '鈴木 六郎の社内SSOを外す' }).click()
    await expect(users.getByRole('row', { name: /鈴木 六郎/ })).not.toContainText('suzuki@corp')
    await page.reload()
    await expect(page.getByRole('button', { name: '社内SSO で入る' })).toBeVisible()
  })

  test('本人がSSOのアカウントを加えると、同じ利用者として入れる', async ({ page }) => {
    await page.goto('/#asset')
    await login(page, 'tester', 'e2e password 123', 'このシステムのアカウント')
    await page.getByText('試験 花子').click()
    await page.getByRole('button', { name: '社内SSO のアカウントを加える' }).click()
    await passIdp(page, 'sso-hanako')
    await expect(page.getByRole('status').filter({ hasText: 'アカウントを加えました' })).toBeVisible()
    expect(new URL(page.url()).hash).toBe('#asset')
    await page.getByText('試験 花子').click()
    await expect(page.getByText('社内SSO: hanako@corp')).toBeVisible()
    await page.getByRole('button', { name: 'ログアウト' }).click()
    await page.getByRole('button', { name: '社内SSO で入る' }).click()
    await expect(page.getByLabel('プロジェクト')).toHaveText('販売管理刷新')
  })

  test('移行のための一括の結び付けは、誤りがあれば何も変えない', async ({ page }) => {
    await admin(page)
    await page.getByText('社内アカウントをまとめて結び付ける').click()
    const box = page.getByLabel('結び付けの一覧')
    await box.fill('layout\tsub-layout\nnobody\tsub-x')
    await page.getByRole('button', { name: '確かめる（2件）' }).click()
    await expect(page.getByText('誤りが1件あります。何も変えていません')).toBeVisible()
    await expect(page.getByRole('button', { name: '結び付ける（1件）' })).toBeDisabled()
    await box.fill('layout\tsub-layout')
    await page.getByRole('button', { name: '確かめる（1件）' }).click()
    await page.getByRole('button', { name: '結び付ける（1件）' }).click()
    await expect(page.getByText('1件を結び付けました')).toBeVisible()
    await expect(page.getByRole('region', { name: '利用者', exact: true }).getByRole('row', { name: /配置 次郎 layout/ })).toContainText('sub-layout')
  })
})

test('AI用のトークンは役割を絞って発行でき、接続先が示され、MCPで使える', async ({ page, playwright, baseURL }) => {
  await page.goto('/#settings')
  const tokens = page.getByRole('region', { name: 'APIトークン' })
  await tokens.getByLabel('使い道').selectOption({ label: '資産と実行（AI・CI）' })
  await tokens.getByLabel('トークンの用途').fill('設計のAI')
  await expect(tokens.getByLabel('トークンの役割').locator('option')).toHaveText(['閲覧者', '実行者', '設計者'])
  await tokens.getByLabel('トークンの役割').selectOption({ label: '閲覧者' })
  await tokens.getByRole('button', { name: '発行する' }).click()
  const shown = tokens.getByRole('status')
  await expect(shown).toContainText(`${baseURL}/mcp`)
  const token = await shown.locator('code').first().innerText()
  await expect(tokens.getByRole('row', { name: /設計のAI/ })).toContainText('閲覧者')
  const outside = await playwright.request.newContext({ extraHTTPHeaders: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, ...nobody })
  const r = await (await outside.post(`${baseURL}/mcp`, { data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_assets', arguments: { q: 'IT-RUN', types: ['integration'] } } } })).json() as { result: { structuredContent: { items: { code: string }[] } } }
  expect(r.result.structuredContent.items).toMatchObject([{ code: 'IT-RUN' }])
  await outside.dispose()
})

test('監査ログを絞り込み、内容を開き、CSVで保存できる', async ({ page }) => {
  await page.goto('/#settings')
  await page.getByRole('link', { name: '監査ログを見る' }).click()
  await expect(page.getByRole('heading', { name: '監査ログ' })).toBeVisible()
  await page.getByLabel('操作の種類').selectOption({ label: '接続先の設定' })
  const row = page.getByRole('row', { name: /接続先の設定/ })
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('試験 花子')
  await row.getByRole('button', { name: '詳細' }).click()
  await expect(page.getByText('endpoint.set')).toBeVisible()
  const saved = page.waitForEvent('download')
  await page.getByRole('button', { name: 'CSVで保存' }).click()
  const file = await saved
  expect(file.suggestedFilename()).toBe('監査ログ.csv')
  expect(await readFile(await file.path(), 'utf8')).toContain('接続先の設定')
  await page.getByLabel('開始日').fill('2099-01-01')
  await expect(page.getByText('当てはまる記録はありません')).toBeVisible()
})
