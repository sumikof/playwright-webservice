import { readFileSync } from 'node:fs'
import { expect, type Locator, type Page, test } from '@playwright/test'

const cell = (page: Page, rowNo: number, col: string): Locator => page.locator(`[role=row][aria-rowindex="${rowNo + 1}"] [data-col="${col}"]`)
const paste = async (page: Page, text: string): Promise<void> => {
  await page.evaluate((t) => navigator.clipboard.writeText(t), text)
  await page.keyboard.press('Control+v')
}
const save = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: /^保存（/ }).click()
  await expect(page.getByText(/件を保存しました/)).toBeVisible()
}

/** 仕様と列(数量・期待メッセージ)を画面から作る。ほかの試験と仕様を分ける */
async function createSpec(page: Page, code: string, name: string): Promise<void> {
  await page.goto('/#integration')
  await page.getByRole('button', { name: '＋仕様' }).click()
  const dialog = page.getByRole('dialog', { name: 'テスト仕様の作成' })
  await dialog.getByLabel('コード').fill(code)
  await dialog.getByLabel('名称').fill(name)
  await dialog.getByRole('button', { name: '作成する' }).click()
  await page.getByRole('tab', { name: '列の定義' }).click()
  await page.getByRole('button', { name: '＋ 入力値の列' }).click()
  await page.getByLabel('1列目の見出し').fill('数量')
  await page.getByLabel('1列目の参照名').fill('qty')
  await page.getByLabel('1列目の型').selectOption('number')
  await page.getByRole('button', { name: '＋ 期待値の列' }).click()
  await page.getByLabel('2列目の見出し').fill('期待メッセージ')
  await page.getByLabel('2列目の参照名').fill('msg')
  await page.getByRole('button', { name: '手順と列を保存' }).click()
  await expect(page.getByLabel('1列目の参照名')).toBeDisabled()
  await page.getByRole('tab', { name: 'ケース' }).click()
}

test('仕様と列を作り、貼り付けたケースを保存すると、開き直しても残る', async ({ page }) => {
  await createSpec(page, 'IT-SAVE', '保存の試験')
  await page.getByRole('button', { name: '行追加' }).click()
  await cell(page, 1, 'code').click()
  await paste(page, 'A-1\tA-2\nB-1\tB-2')
  await cell(page, 1, 'qty').click()
  await paste(page, '10\t登録しました\n000\t')
  await save(page)
  await page.reload()
  await expect(cell(page, 1, 'code')).toHaveText('A-1')
  await expect(cell(page, 1, 'qty')).toHaveText('10')
  await expect(cell(page, 1, 'msg')).toHaveText('登録しました')
  await expect(cell(page, 2, 'code')).toHaveText('B-1')

  await cell(page, 1, 'qty').click()
  await page.keyboard.type('25')
  await page.keyboard.press('Enter')
  await save(page)
  await cell(page, 1, 'qty').click()
  await page.getByRole('tab', { name: '変更履歴' }).click()
  await expect(page.getByRole('region', { name: '実行結果と証跡' }).getByText('数量: 10 → 25')).toBeVisible()
})

test('保存していない変更があるときは、別の仕様へ移る前に確かめる', async ({ page }) => {
  await createSpec(page, 'IT-LEAVE', '離脱の試験')
  await page.getByRole('button', { name: '行追加' }).click()
  await cell(page, 1, 'code').click()
  await page.keyboard.type('L-1')
  await page.keyboard.press('Enter')
  // 確認はクリックの後に開くため、開いて閉じるまで待つ
  const leave = async (answer: 'accept' | 'dismiss'): Promise<void> => {
    const answered = page.waitForEvent('dialog').then((d) => d[answer]())
    await page.getByRole('treeitem', { name: /受注登録/ }).click()
    await answered
  }
  await leave('dismiss')
  await expect(cell(page, 1, 'code')).toHaveText('L-1')
  await leave('accept')
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
})

test('2人が同じ行を編集したら、値を見比べて残す方を選べる', async ({ page, browser }) => {
  await createSpec(page, 'IT-CONF', '競合の試験')
  await page.getByRole('button', { name: '行追加' }).click()
  await cell(page, 1, 'code').click()
  await page.keyboard.type('C-1')
  await page.keyboard.press('Enter')
  await save(page)

  const context = await browser.newContext({ storageState: 'test-results/.auth/partner.json' })
  const other = await context.newPage()
  await other.goto(page.url())
  for (const [p, qty, msg] of [[page, '1', '自分の文'], [other, '2', '']] as const) {
    await cell(p, 1, 'qty').click()
    await p.keyboard.type(qty)
    await p.keyboard.press('Tab')
    if (msg) { await p.keyboard.type(msg); await p.keyboard.press('Enter') }
  }
  await save(other)
  await page.getByRole('button', { name: /^保存（/ }).click()
  const dialog = page.getByRole('dialog', { name: '他の利用者の変更との競合' })
  await expect(dialog.getByRole('row')).toHaveCount(3)
  await dialog.getByRole('radio', { name: '2', exact: true }).check()
  await dialog.getByRole('button', { name: '選んだ内容で保存する' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('button', { name: '保存（0件）' })).toBeVisible()
  await page.reload()
  await expect(cell(page, 1, 'qty')).toHaveText('2')
  await expect(cell(page, 1, 'msg')).toHaveText('自分の文')
  await context.close()
})

test('通信が切れて保存できなくても編集は残り、つながれば保存できる', async ({ page }) => {
  await createSpec(page, 'IT-NET', '通信断の試験')
  await page.getByRole('button', { name: '行追加' }).click()
  await cell(page, 1, 'code').click()
  await page.keyboard.type('N-1')
  await page.keyboard.press('Enter')
  // サーバーは処理したが、応答だけが届かなかった場合
  await page.route('**/cases/batchUpdate', async (route) => { await route.fetch(); await route.abort() }, { times: 1 })
  await page.getByRole('button', { name: /^保存（/ }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(cell(page, 1, 'code')).toHaveText('N-1')
  await save(page)
  await page.reload()
  await expect(cell(page, 1, 'code')).toHaveText('N-1')
  await expect(page.getByRole('grid')).toHaveAttribute('aria-rowcount', '2')
})

test('共通データを登録し、ケースから参照を選んで入れられる', async ({ page }) => {
  await page.goto('/#asset')
  await page.getByLabel('コード').fill('customer')
  await page.getByLabel('名称').fill('得意先')
  await page.getByRole('button', { name: '追加する' }).click()
  await page.getByRole('button', { name: '＋ 列', exact: true }).click()
  await page.getByLabel('1列目の見出し').fill('得意先コード')
  await page.getByLabel('1列目の参照名').fill('code')
  await page.getByRole('button', { name: '列の定義を保存' }).click()
  await expect(page.getByLabel('1列目の参照名')).toBeDisabled()
  await page.getByRole('tab', { name: 'データ', exact: true }).click()
  await page.getByRole('button', { name: '行追加' }).click()
  await cell(page, 1, 'key').click()
  await paste(page, 'A\t全環境\t00001001')
  await save(page)
  await expect(page.getByRole('option', { name: '得意先 1' })).toContainText('1')

  // CSV に出し、表計算ソフトで直したものを取り込む。保存するまでは元に戻せる
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'CSV出力' }).click()
  const csv = readFileSync(await (await download).path(), 'utf8')
  expect(csv).toContain('00001001')
  await page.getByLabel('取り込むCSV').setInputFiles({ name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from(`${csv.trimEnd().replace('00001001', '00001009')}\r\nB10,全環境,2\r\nB2,全環境,3\r\n`) })
  await expect(cell(page, 1, 'code')).toHaveText('00001009')
  await expect(page.getByRole('status').filter({ hasText: '追加 2行、変更 1行' })).toBeVisible()
  await page.getByLabel('並べ替え').selectOption('行の名前')
  await expect(cell(page, 2, 'key')).toHaveText('B2')
  await page.getByRole('button', { name: '降順にする' }).click()
  await expect(cell(page, 1, 'key')).toHaveText('B10')
  await page.getByLabel('並べ替え').selectOption('')
  await expect(cell(page, 1, 'key')).toHaveText('A')
  await cell(page, 1, 'key').click()
  await page.keyboard.press('Control+z')
  await expect(cell(page, 1, 'code')).toHaveText('00001001')

  await createSpec(page, 'IT-REF', '参照の試験')
  await page.getByRole('button', { name: '行追加' }).click()
  await cell(page, 1, 'msg').click()
  await page.getByRole('button', { name: '期待メッセージに参照を入れる' }).click()
  await page.getByRole('dialog', { name: '参照の選択' }).getByRole('button', { name: /shared\.customer\.A\.code/ }).click()
  await expect(cell(page, 1, 'msg')).toHaveText('shared.customer.A.code')
  await save(page)
})

test('別の仕様を開いても、ツリーの検索条件は残る', async ({ page }) => {
  await createSpec(page, 'IT-TREE', 'ツリーの試験')
  await page.getByLabel('テスト仕様を検索').fill('it-')
  await page.getByRole('treeitem', { name: /受注登録/ }).click()
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
  await expect(page.getByLabel('テスト仕様を検索')).toHaveValue('it-')
})
