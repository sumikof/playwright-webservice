import { expect, type Locator, type Page, test } from '@playwright/test'

test.describe.configure({ mode: 'serial' })
const cell = (page: Page, rowNo: number, col: string): Locator => page.locator(`[role=row][aria-rowindex="${rowNo + 1}"] [data-col="${col}"]`)
const result = (page: Page): Locator => page.getByRole('region', { name: '実行結果と証跡' })
const filter = (page: Page, name: string): Promise<void> => page.getByRole('group', { name: '絞り込み' }).getByRole('button', { name }).click()
const confirm = (page: Page): Locator => page.getByRole('dialog', { name: '実行の確認' })

test.beforeEach(async ({ page }) => {
  await page.goto('/#integration')
  await page.getByRole('treeitem', { name: /受注の実行/ }).click()
  await expect(cell(page, 1, 'code')).toHaveText('R001')
  await expect(page.getByLabel('実行する環境')).toHaveValue(/.+/)
})

test('選択した行を実行し、画面を操作しなくても結果が届く', async ({ page }) => {
  await cell(page, 1, 'code').click()
  await page.getByRole('button', { name: '▶ 実行（1件）' }).click()
  await expect(cell(page, 1, 'latest')).toHaveText(/PASS$/)
  await expect(result(page).getByRole('row', { name: /登録された数量/ })).toContainText('PASS')
  await result(page).getByRole('tab', { name: '工程と送受信' }).click()
  await expect(result(page).getByText('"customer": "C1"').first()).toBeVisible()
})

test('全件を実行し、失敗を1クリックで確認して、失敗だけを再実行する', async ({ page }) => {
  await cell(page, 1, 'code').click()
  await page.keyboard.press('Control+a')
  await page.getByRole('button', { name: '▶ 実行（30件）' }).click()
  // 実行済みの行を含むため、二重登録の注意を示す
  await expect(confirm(page)).toContainText('1件は実行済みです')
  await confirm(page).getByRole('button', { name: '30件を実行する' }).click()
  await expect(cell(page, 3, 'latest')).toHaveText(/FAIL$/, { timeout: 20_000 })
  await expect(page.getByRole('button', { name: '失敗のみ再実行（10件）' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('status', { name: '実行の進捗' })).toHaveCount(0)

  await filter(page, 'FAIL')
  await cell(page, 1, 'latest').click()
  await expect(result(page).getByRole('row', { name: /登録された数量/ })).toContainText('999')
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
  await filter(page, 'ERROR')
  await cell(page, 1, 'latest').click()
  await expect(result(page)).toContainText('画面が見つかりません')
  await expect(result(page)).toContainText('業務データが更新された可能性があります')
})

test('実行後に編集した行の結果は、編集前のものと示す', async ({ page }) => {
  const latest = cell(page, 2, 'latest')
  await expect(latest).toHaveText(/PASS$/)
  await cell(page, 2, 'qty').click()
  await page.keyboard.type('5')
  await page.keyboard.press('Enter')
  await expect(latest).toContainText('編集前')
  await page.keyboard.press('Control+z')
  await expect(latest).not.toContainText('編集前')
})

test('絞り込み中に実行結果が届いても行がずれず、編集した行へ保存する', async ({ page }) => {
  await filter(page, 'FAIL')
  await expect(cell(page, 1, 'code')).toHaveText('R003')
  // 期待値を直して保存し、直したものも含めて失敗だけを再実行する
  await cell(page, 1, 'expQty').click()
  await page.keyboard.type('3')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: /^失敗のみ再実行/ }).click()
  await confirm(page).getByRole('button', { name: /件を実行する/ }).click()
  await cell(page, 4, 'expQty').click()
  await page.keyboard.type('777')
  await expect(cell(page, 1, 'latest')).toHaveText(/PASS$/, { timeout: 20_000 })
  await page.keyboard.press('Enter')
  await expect(cell(page, 4, 'code')).toHaveText('R012')
  await expect(cell(page, 4, 'expQty')).toHaveText('777')
  // 結果が変わった行は、更新を押すまで一覧に残る
  await expect(cell(page, 1, 'code')).toHaveText('R003')
  await page.getByRole('button', { name: '絞り込みを更新' }).click()
  await expect(cell(page, 1, 'code')).not.toHaveText('R003')
  await page.keyboard.press('Control+z')
})

test('入力に問題がある行を除いて実行し、理由と行を示す', async ({ page }) => {
  await cell(page, 1, 'code').click()
  await page.getByRole('button', { name: '行追加' }).click()
  await expect(cell(page, 2, 'code')).toHaveText('')
  await cell(page, 2, 'code').click()
  await page.keyboard.type('BAD')
  await page.keyboard.press('Enter')
  await cell(page, 2, 'code').click()
  await page.keyboard.press('Shift+ArrowUp')
  await page.getByRole('button', { name: '▶ 実行（2件）' }).click()
  await expect(confirm(page)).toContainText('入力に問題がある1件は実行しません')
  await expect(confirm(page).getByRole('listitem').first()).toContainText('BAD')
  await confirm(page).getByRole('button', { name: 'やめる' }).click()
})

test('試行の履歴から、過去の結果を開ける', async ({ page }) => {
  await page.getByLabel('受注の実行を検索').fill('R006')
  await cell(page, 1, 'code').click()
  await result(page).getByRole('tab', { name: '試行履歴' }).click()
  await expect(result(page).getByRole('row')).toHaveCount(3)
  await result(page).getByRole('button', { name: '結果を見る' }).last().click()
  await expect(result(page)).toContainText('最新ではありません')
  await expect(result(page).getByRole('row', { name: /登録された数量/ })).toContainText('FAIL')
})

test('応答が消えた更新操作は送り直さず、確認した内容を入力して続ける', async ({ page }) => {
  await cell(page, 1, 'customer').click()
  await page.keyboard.type('LOST')
  await page.keyboard.press('Enter')
  await cell(page, 1, 'code').click()
  await page.getByRole('button', { name: '▶ 実行（1件）' }).click()
  await confirm(page).getByRole('button', { name: '1件を実行する' }).click()
  await expect(cell(page, 1, 'latest')).toHaveText(/結果確認$/)
  await expect(result(page)).toContainText('自動では送り直していません')
  await expect(result(page)).toContainText('customer: LOST')
  if (process.env.SHOT2) await page.screenshot({ path: process.env.SHOT2 })
  await result(page).getByRole('radio', { name: /登録されていた（/ }).check()
  // 空欄のまま確定できない。空文字とみなすと、確かめていないのに合格することがある
  await result(page).getByLabel('確認した内容').fill('受注一覧で確認')
  await result(page).getByRole('button', { name: '確定する' }).click()
  await expect(result(page).getByLabel('結果の message')).toHaveAttribute('aria-invalid', 'true')
  await result(page).getByLabel('結果の message').fill('登録しました')
  await result(page).getByLabel('結果の orderId').fill('O-C1')
  await result(page).getByLabel('確認した内容').fill('受注一覧で確認')
  await result(page).getByRole('button', { name: '確定する' }).click()
  await expect(cell(page, 1, 'latest')).toHaveText(/PASS$/)
  await result(page).getByRole('tab', { name: '工程と送受信' }).click()
  await expect(result(page)).toContainText('受注一覧で確認')
})

test('開始の応答を失っても、もう一度押したときに二重に実行しない', async ({ page }) => {
  await page.getByLabel('受注の実行を検索').fill('R004')
  await cell(page, 1, 'code').click()
  const sent: { key: string | undefined; batchId: string }[] = []
  await page.route('**/batches', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const response = await route.fetch()
    sent.push({ key: route.request().headers()['idempotency-key'], batchId: (await response.json()).batchId })
    return sent.length === 1 ? route.abort() : route.fulfill({ response })
  })
  for (let i = 1; i <= 2; i++) {
    await page.getByRole('button', { name: '▶ 実行（1件）' }).click()
    await confirm(page).getByRole('button', { name: '1件を実行する' }).click()
    await expect.poll(() => sent.length).toBe(i)
    if (i === 1) await expect(page.getByText('サーバーに接続できません')).toBeVisible()
  }
  expect(sent[1]).toEqual(sent[0])
})

test('失敗したときの画面と Trace を、外部へ通信せずに画面の中で開く', async ({ page }) => {
  const outside: string[] = []
  page.context().on('request', (r) => { if (!/^(http:\/\/localhost|data:|blob:)/.test(r.url())) outside.push(r.url()) })
  await page.getByLabel('受注の実行を検索').fill('R030')
  await cell(page, 1, 'code').click()
  await result(page).getByRole('tab', { name: '証跡（2）' }).click()
  await result(page).getByRole('button', { name: 'failure.png を拡大する' }).click()
  const image = page.getByRole('dialog', { name: 'failure.png' })
  await expect.poll(() => image.getByRole('img').evaluate((e) => (e as HTMLImageElement).naturalWidth)).toBe(800)
  await image.getByRole('button', { name: '閉じる' }).click()

  await result(page).getByRole('button', { name: 'Trace を開く' }).click()
  const viewer = page.getByRole('dialog', { name: 'trace.zip' }).frameLocator('iframe')
  await viewer.getByText('Click', { exact: false }).first().click()
  // 操作した時点の画面を再現できる
  await expect(viewer.frameLocator('iframe.snapshot-visible').getByRole('heading', { name: '受注登録' })).toBeVisible()
  if (process.env.SHOT3) await page.screenshot({ path: process.env.SHOT3 })
  expect(outside).toEqual([])
})

test('実行結果の画面で、実行ごとに結果をまとめて見る', async ({ page }) => {
  await page.getByRole('link', { name: '実行結果' }).click()
  const list = page.getByRole('navigation', { name: '実行の一覧' })
  await list.getByRole('button', { name: /30件/ }).click()
  await filter(page, 'ERROR')
  await expect(cell(page, 1, 'code')).toHaveText('R030')
  await cell(page, 1, 'code').click()
  await expect(result(page)).toContainText('画面が見つかりません')
  if (process.env.SHOT4) await page.screenshot({ path: process.env.SHOT4 })
  await page.getByRole('link', { name: 'テスト仕様を開く' }).click()
  await expect(cell(page, 1, 'code')).toHaveText('R001')
})
