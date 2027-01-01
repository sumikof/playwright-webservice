import { readFile } from 'node:fs/promises'
import { expect, type Locator, type Page, test } from '@playwright/test'

const grid = (page: Page): Locator => page.getByRole('grid')
/** rowNo は1始まりの表示行番号 */
const cell = (page: Page, rowNo: number, col: string): Locator =>
  page.locator(`[role=row][aria-rowindex="${rowNo + 1}"] [data-col="${col}"]`)
const setClipboard = (page: Page, text: string): Promise<void> => page.evaluate((t) => navigator.clipboard.writeText(t), text)
const getClipboard = (page: Page): Promise<string> => page.evaluate(() => navigator.clipboard.readText())

test.beforeEach(async ({ page }) => {
  await page.goto('/#integration')
  await page.getByRole('treeitem', { name: /受注登録/ }).click()
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
  await expect(page.getByText('10,000件', { exact: true })).toBeVisible()
})

test('10,000件を仮想化して表示し、末尾まで移動できる(AT-01)', async ({ page }) => {
  await expect(grid(page)).toHaveAttribute('aria-rowcount', '10001')
  expect(await page.locator('[role=row]').count()).toBeLessThan(80)
  await cell(page, 1, 'name').click()
  await page.keyboard.press('Control+End')
  await expect(cell(page, 10_000, 'code')).toBeVisible()
  await expect(cell(page, 10_000, 'code')).toHaveText('Q10000')
})

test('Excelから100行を貼り付け、型違反のセルを示し、1回で元に戻せる(AT-02)', async ({ page }) => {
  const lines = Array.from({ length: 100 }, (_, i) => [`000${i}`, `P-${i}`, i === 41 ? '十個' : String(i), '1,200', '2027/1/5'].join('\t'))
  await setClipboard(page, `${lines.join('\r\n')}\r\n`)
  await cell(page, 1, 'customer').click()
  await page.keyboard.press('Control+v')
  await expect(page.getByRole('status')).toContainText('100行 × 5列を貼り付けました。入力エラー 1件')
  await expect(cell(page, 1, 'customer')).toHaveText('0000') // 先頭ゼロを保つ
  await expect(cell(page, 1, 'price')).toHaveText('1200')
  await expect(cell(page, 1, 'due')).toHaveText('2027-01-05')

  await page.getByRole('button', { name: '最初のエラーへ' }).click()
  await expect(cell(page, 42, 'qty')).toHaveText('十個')
  await expect(cell(page, 42, 'qty')).toHaveAttribute('aria-invalid', 'true')
  await page.keyboard.type('10')
  await page.keyboard.press('Enter')
  await expect(cell(page, 42, 'qty')).toHaveText('10')

  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+Home')
  await expect(cell(page, 1, 'customer')).toHaveText('shared.customer.A.code')
  await expect(page.getByRole('button', { name: /^保存（/ })).toBeDisabled()
})

test('末尾への貼り付けは不足行を追加する', async ({ page }) => {
  await setClipboard(page, 'N1\tA\r\nN2\tB\r\nN3\tC')
  await cell(page, 1, 'code').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Home')
  await page.keyboard.press('Control+v')
  await expect(page.getByRole('status')).toContainText('2行を追加')
  await expect(grid(page)).toHaveAttribute('aria-rowcount', '10003')
})

test('セルを選んだまま日本語変換で入力できる', async ({ page, context }) => {
  await cell(page, 2, 'remark').click()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 229, key: 'Process', code: 'KeyJ' })
  await cdp.send('Input.imeSetComposition', { text: 'じ', selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.imeSetComposition', { text: 'じゅちゅう', selectionStart: 5, selectionEnd: 5 })
  await cdp.send('Input.insertText', { text: '受注' })
  await page.keyboard.press('Enter')
  await expect(cell(page, 2, 'remark')).toHaveText('受注')
})

test('NULL・空文字・未設定を区別して表示し、コピーで失わない', async ({ page }) => {
  await expect(cell(page, 1, 'remark')).toHaveText('NULL')
  await expect(cell(page, 6, 'remark')).toHaveText('空文字')
  await cell(page, 5, 'qty').click()
  await page.keyboard.press('Control+c')
  expect(await getClipboard(page)).toBe('\r\n')
  await cell(page, 6, 'remark').click()
  await page.keyboard.press('Control+c')
  expect(await getClipboard(page)).toBe('""')
  await cell(page, 2, 'remark').click()
  await page.keyboard.press('Control+v')
  await expect(cell(page, 2, 'remark')).toHaveText('空文字')
})

test('範囲選択してCtrl+Enterと一括入力欄で同じ値を入れる', async ({ page }) => {
  await cell(page, 1, 'qty').click()
  await cell(page, 4, 'qty').click({ modifiers: ['Shift'] })
  await page.keyboard.type('7')
  await page.keyboard.press('Control+Enter')
  for (const r of [1, 4]) await expect(cell(page, r, 'qty')).toHaveText('7')
  await page.getByLabel('一括入力する値').fill('8')
  await page.getByRole('button', { name: '選択4セルに入力' }).click()
  await expect(cell(page, 3, 'qty')).toHaveText('8')
})

test('ケースを1操作で複製し、その場で編集できる', async ({ page }) => {
  await cell(page, 3, 'name').click()
  await page.getByRole('button', { name: '複製' }).click()
  await expect(cell(page, 4, 'code')).toHaveText('Q00003-複製')
  await cell(page, 4, 'qty').dblclick()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('500')
  await page.keyboard.press('Tab')
  await expect(cell(page, 4, 'qty')).toHaveText('500')
  await expect(cell(page, 3, 'qty')).toHaveText('999')
})

test('検索と絞り込みで件数を示し、非表示のチェック行を明示する', async ({ page }) => {
  await cell(page, 1, 'name').click()
  await page.keyboard.press('Shift+Space')
  await expect(page.getByText('チェック 1件')).toBeVisible()
  await page.getByRole('group', { name: '絞り込み' }).getByRole('button', { name: 'FAIL' }).click()
  await expect(page.getByText('うち1件は絞り込みで非表示')).toBeVisible()
  await expect(page.getByText('0 / 10,000件を表示')).toBeVisible()
  await page.getByRole('group', { name: '絞り込み' }).getByRole('button', { name: '未実行' }).click()
  await page.getByLabel('受注登録を検索').fill('Q00032')
  await expect(page.getByText('1 / 10,000件を表示')).toBeVisible()
})

test('該当0件でも画面が壊れず、条件を消せば戻る', async ({ page }) => {
  await page.getByLabel('受注登録を検索').fill('該当なし')
  await expect(page.getByText('条件に一致する行がありません')).toBeVisible()
  await grid(page).getByRole('textbox').focus()
  for (const k of ['Delete', 'Control+c', 'Control+v', 'Control+d', 'ArrowDown', 'F2']) await page.keyboard.press(k)
  await page.getByLabel('受注登録を検索').fill('')
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
})

test('セル内の改行を、詳細欄に触れただけで失わない', async ({ page }) => {
  await setClipboard(page, '"1行目\n2行目"')
  await cell(page, 2, 'remark').click()
  await page.keyboard.press('Control+v')
  const field = page.getByRole('complementary', { name: '詳細' }).getByRole('textbox', { name: '摘要', exact: true })
  await field.click()
  await cell(page, 2, 'remark').click()
  await expect(field).toHaveValue('1行目\n2行目')
  await page.keyboard.press('Control+c')
  expect((await getClipboard(page)).replaceAll('\r', '')).toBe('"1行目\n2行目"')
})

test('キーボードだけで表の外へ出られる', async ({ page }) => {
  await cell(page, 1, 'code').click()
  await page.keyboard.press('Shift+Tab')
  await expect(grid(page).getByRole('textbox')).not.toBeFocused()
  await cell(page, 1, 'code').click()
  await page.keyboard.press('End')
  await page.keyboard.press('Tab')
  await expect(grid(page).getByRole('textbox')).not.toBeFocused()
})

test('結果の列も、表示どおりの文字でコピーできる', async ({ page }) => {
  await cell(page, 1, 'latest').click()
  const shown = (await cell(page, 1, 'latest').textContent())!
  await page.keyboard.press('Control+c')
  const copied = await getClipboard(page)
  expect(copied).not.toBe('')
  expect(shown).toContain(copied)
})

test('上限を超える行数の貼り付けは、何も変更せずに理由を示す', async ({ page }) => {
  const before = await cell(page, 1, 'remark').textContent()
  await setClipboard(page, 'x\n'.repeat(20_001))
  await cell(page, 1, 'remark').click()
  await page.keyboard.press('Control+v')
  await expect(page.getByText('一度に貼り付けられるのは20,000行まで')).toBeVisible()
  await expect(cell(page, 1, 'remark')).toHaveText(before!)
})

test('外部のオリジンへ一切アクセスしない(閉域)', async ({ page }) => {
  const external: string[] = []
  page.on('request', (r) => {
    if (!r.url().startsWith('http://localhost:4173') && !r.url().startsWith('data:')) external.push(r.url())
  })
  await page.reload()
  for (const [name, text] of [['ホーム', '対応が必要なものはありません'], ['シナリオテスト', '「＋シナリオ」からシナリオを作成してください'], ['テスト計画', '「＋計画」から作成してください'], ['環境・設定', '営業日カレンダー']] as const) {
    await page.getByRole('link', { name }).click()
    await expect(page.getByText(text).first()).toBeVisible()
  }
  expect(external).toEqual([])
})

test('CSVで出力し、Excelで直したファイルを取り込む。確認するまで表は変わらない', async ({ page }) => {
  const download = page.waitForEvent('download')
  await page.getByRole('link', { name: 'CSV出力' }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.csv$/)
  const csv = await readFile(await file.path(), 'utf8')
  const [head, first] = csv.replace('\uFEFF', '').split('\r\n') as [string, string]
  // 日本語版 Excel の保存形式(Shift_JIS)。「変更太郎」「新規」
  const sjis = (s: string): Buffer => Buffer.from(s, 'latin1')
  const [renamed, added] = [sjis('\x95\xcf\x8d\x58\x91\xbe\x98\x59'), sjis('\x90\x56\x8b\x4b')]
  const heads = [...head.matchAll(/\[([\w-]+)\]/g)].map((m) => m[1])
  const id = /[0-9a-f-]{36}/.exec(first)![0]
  const import_ = (buffer: Buffer): Promise<void> => page.getByLabel('取り込むCSV').setInputFiles({ name: 'cases.csv', mimeType: 'text/csv', buffer })
  expect(heads).toContain('name')
  await import_(Buffer.concat([Buffer.from('[code],[name],[_id],[_version]\r\nQ00001,'), renamed, Buffer.from(`,${id},1\r\nCSV-1,`), added, Buffer.from(',,\r\n')]))
  const dialog = page.getByRole('dialog', { name: 'CSVの取り込みの確認' })
  await expect(dialog).toContainText('追加 1件　変更 1件')
  await expect(dialog).toContainText('Shift_JIS')
  await expect(dialog.getByRole('row', { name: /Q00001/ })).toContainText('変更太郎')
  if (process.env.SHOT5) await page.screenshot({ path: process.env.SHOT5 })
  await dialog.getByRole('button', { name: '2件を表に反映する' }).click()
  await expect(cell(page, 1, 'name')).toHaveText('変更太郎')
  await expect(page.getByRole('button', { name: '保存（2件）' })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'CSV取込…' })).toBeDisabled()
  await cell(page, 1, 'name').click()
  await page.keyboard.press('Control+z')
  await expect(page.getByRole('button', { name: /^保存（/ })).toBeDisabled()
  await expect(cell(page, 1, 'name')).not.toHaveText('変更太郎')

  await import_(Buffer.from('ケースID\nX1\nX1\n'))
  const failure = page.getByRole('dialog', { name: 'CSVを取り込めません' })
  await expect(failure).toContainText('2行目')
  await failure.getByRole('button', { name: '閉じる' }).click()
  await import_(Buffer.from([0x82, 0xff, 0xff]))
  await expect(failure).toContainText('文字コードを読み取れません')
})
