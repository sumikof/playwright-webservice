import { AxeBuilder } from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'

/** 読み上げの名前・構造・色の濃さなどを、機械で調べられる範囲で調べる（WCAG 2.1 AA）。明暗の両方の配色で行う */
async function inspect(page: Page, name: string, skip: string[] = []): Promise<void> {
  for (const theme of ['light', 'dark']) {
    await page.locator('.app').evaluate((e, t) => { (e as HTMLElement).dataset.theme = t }, theme)
    const { violations } = await new AxeBuilder({ page }).options({ runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'], rules: Object.fromEntries([...['page-has-heading-one', 'empty-table-header', 'heading-order', 'landmark-one-main'].map((r) => [r, { enabled: true }]), ...skip.map((r) => [r, { enabled: false }])]) }).analyze()
    expect.soft(violations.map((v) => `${v.id}（${v.help}）: ${v.nodes.slice(0, 4).map((n) => `${n.target.join(' ')} ${n.any[0]?.message ?? n.failureSummary ?? ''}`).join(' | ')}`), `${name}・${theme}`).toEqual([])
  }
}
/** 表の入力欄とツリーの「…」は、決まった子要素だけを許す規則から外れる。入力欄の読み上げは下の試験で確かめる */
const GRID = ['aria-required-children']
const settle = async (page: Page): Promise<void> => {
  await page.getByRole('navigation', { name: 'メインメニュー' }).waitFor()
  await page.waitForTimeout(700)
  await expect(page.getByText('読み込んでいます')).toHaveCount(0)
}
const SCREENS = [['ホーム', '#home'], ['テスト計画', '#plan'], ['実行結果', '#result'], ['共通資産', '#asset'], ['要求・観点', '#asset/quality'], ['スイート', '#asset/suites'], ['取込・出力', '#asset/transfer'], ['環境・設定', '#settings'], ['監査ログ', '#settings/audit']] as const
for (const [name, hash] of SCREENS) {
  test(`読み上げと見やすさ: ${name}`, async ({ page }) => {
    await page.goto(`/${hash}`)
    await settle(page)
    await inspect(page, name, hash === '#asset/quality' ? GRID : [])
  })
}
for (const [kind, tree] of [['integration', /受注登録/], ['scenario', /受注から出荷まで/]] as const) {
  test(`読み上げと見やすさ: 表と結果（${kind}）`, async ({ browser }) => {
    const context = await browser.newContext({ storageState: `test-results/.auth/${kind === 'scenario' ? 'scenario' : 'tester'}.json` })
    const page = await context.newPage()
    await page.goto(`/#${kind}`)
    await page.getByRole('treeitem', { name: tree }).click()
    await page.locator('[role=row][aria-rowindex="2"] [data-col="code"]').click()
    await settle(page)
    await inspect(page, kind, GRID)
    await context.close()
  })
}
test('キーボードだけで、仕様を選び、表の値を読み上げで確かめながら動ける', async ({ page }) => {
  await page.goto('/#integration')
  const tree = page.getByRole('tree')
  await page.getByRole('searchbox', { name: 'テスト仕様を検索' }).focus()
  // ツリーは Tab で1か所だけに止まり、行の間は矢印キーで動く
  for (let i = 0; i < 6 && !(await tree.evaluate((e) => e.contains(document.activeElement))); i++) await page.keyboard.press('Tab')
  await page.keyboard.press('Home')
  const folder = page.locator('[role=treeitem]:focus')
  await expect(folder).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('ArrowLeft')
  await expect(folder).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('ArrowRight')
  await expect(folder).toHaveAttribute('aria-expanded', 'true')
  for (let i = 0; i < 10 && !(await page.locator('[role=treeitem]:focus').innerText()).includes('受注登録'); i++) await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.locator('[role=treeitem]:focus')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('10,000件', { exact: true })).toBeVisible()
  const cell = page.locator('textarea.g-input')
  for (let i = 0; i < 40 && !(await cell.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(cell).toBeFocused()
  await page.keyboard.press('Control+Home')
  await expect(cell).toHaveAccessibleName('1行 ケースID')
  await expect(cell).toHaveAccessibleDescription('Q00001')
  await page.keyboard.press('ArrowDown')
  await expect(cell).toHaveAccessibleDescription('Q00002')
})
test.describe('ログインの前', () => {
  test.use({ storageState: { cookies: [], origins: [] } })
  test('読み上げと見やすさ: ログイン', async ({ page }) => {
    await page.goto('/')
    await page.getByLabel('利用者名').waitFor()
    await inspect(page, 'ログイン')
  })
})
