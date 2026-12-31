import { expect, type Locator, type Page, test } from '@playwright/test'

const grid = (page: Page): Locator => page.getByRole('grid')
/** rowNo は1始まりの表示行番号 */
const cell = (page: Page, rowNo: number, col: string): Locator =>
  page.locator(`[role=row][aria-rowindex="${rowNo + 1}"] [data-col="${col}"]`)
const setClipboard = (page: Page, text: string): Promise<void> => page.evaluate((t) => navigator.clipboard.writeText(t), text)
const getClipboard = (page: Page): Promise<string> => page.evaluate(() => navigator.clipboard.readText())

test.beforeEach(async ({ page }) => {
  await page.goto('/#integration')
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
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
  await expect(page.getByRole('button', { name: /^保存/ })).toBeDisabled()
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
  await page.getByRole('group', { name: '結果で絞り込み' }).getByRole('button', { name: 'FAIL' }).click()
  await expect(page.getByText('うち1件は絞り込みで非表示')).toBeVisible()
  await page.getByLabel('ケースを検索').fill('Q00032')
  await expect(page.getByText('1 / 10,000件を表示')).toBeVisible()
})

test('失敗を1クリックで確認し、選択して再実行できる', async ({ page }) => {
  await page.getByRole('group', { name: '結果で絞り込み' }).getByRole('button', { name: 'FAIL' }).click()
  await cell(page, 1, 'latest').click()
  const result = page.getByRole('region', { name: '実行結果と証跡' })
  await expect(result.getByRole('row', { name: /受注テーブル登録件数/ })).toContainText('FAIL')
  await page.getByRole('group', { name: '結果で絞り込み' }).getByRole('button', { name: 'すべて' }).click()
  await cell(page, 1, 'code').click()
  await page.getByRole('button', { name: '▶ 実行（1件）' }).click()
  await expect(cell(page, 1, 'latest')).toHaveText(/実行中/)
  await expect(cell(page, 1, 'latest')).toHaveText(/PASS|FAIL|ERROR/)
  await expect(result).toContainText('試行2回')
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

test('列の固定・非表示とペインの折りたたみを保存する', async ({ page }) => {
  await page.getByRole('button', { name: '列…' }).click()
  const item = page.getByRole('dialog', { name: '列の設定' }).getByRole('listitem')
  await item.filter({ hasText: '数量' }).first().getByRole('button', { name: '固定' }).click()
  await item.filter({ hasText: '観点' }).getByRole('checkbox').uncheck()
  await page.getByRole('group', { name: 'ペインの表示' }).getByRole('button', { name: '結果' }).click()
  await page.reload()
  await expect(cell(page, 1, 'qty')).toBeVisible()
  await expect(cell(page, 1, 'view')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '実行結果と証跡' })).toHaveCount(0)
  const frozen = page.locator('[role=row][aria-rowindex="2"] .g-frozen')
  await expect(frozen.locator('[data-col="qty"]')).toBeVisible()
})

test('該当0件でも画面が壊れず、条件を消せば戻る', async ({ page }) => {
  await page.getByLabel('ケースを検索').fill('該当なし')
  await expect(page.getByText('条件に一致するケースがありません')).toBeVisible()
  await grid(page).getByRole('textbox').focus()
  for (const k of ['Delete', 'Control+c', 'Control+v', 'Control+d', 'ArrowDown', 'F2']) await page.keyboard.press(k)
  await page.getByLabel('ケースを検索').fill('')
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
})

test('最後の1列は非表示にできない', async ({ page }) => {
  await page.getByRole('button', { name: '列…' }).click()
  const boxes = page.getByRole('dialog', { name: '列の設定' }).getByRole('checkbox')
  const n = await boxes.count()
  for (let i = 1; i < n; i++) await boxes.nth(i).uncheck()
  await expect(boxes.first()).toBeDisabled()
  await page.reload()
  await expect(cell(page, 1, 'code')).toHaveText('Q00001')
})

test('絞り込み中に実行結果が届いても行がずれず、編集した行へ保存する', async ({ page }) => {
  await page.getByRole('group', { name: '結果で絞り込み' }).getByRole('button', { name: 'FAIL' }).click()
  const code = await cell(page, 4, 'code').textContent()
  await page.getByRole('button', { name: /^失敗のみ再実行/ }).click()
  await cell(page, 4, 'qty').click()
  await page.keyboard.type('777')
  await expect(cell(page, 4, 'latest')).toHaveText(/PASS|FAIL|ERROR/)
  await page.keyboard.press('Enter')
  await expect(cell(page, 4, 'code')).toHaveText(code!)
  await expect(cell(page, 4, 'qty')).toHaveText('777')
  // 結果が変わった行は、更新を押すまで一覧に残る
  await expect(async () => {
    await page.getByRole('button', { name: '絞り込みを更新' }).click({ timeout: 500 })
    await expect(cell(page, 4, 'code')).not.toHaveText(code!, { timeout: 500 })
  }).toPass()
})

test('セル内の改行を、詳細欄に触れただけで失わない', async ({ page }) => {
  await setClipboard(page, '"1行目\n2行目"')
  await cell(page, 2, 'remark').click()
  await page.keyboard.press('Control+v')
  const field = page.getByRole('complementary', { name: '詳細' }).getByLabel('摘要')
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

test('全画面で表だけを広げ、元の配置に戻せる', async ({ page }) => {
  const toggles = page.getByRole('group', { name: 'ペインの表示' })
  await toggles.getByRole('button', { name: 'ツリー' }).click()
  await toggles.getByRole('button', { name: '全画面' }).click()
  await expect(page.getByRole('complementary')).toHaveCount(0)
  await toggles.getByRole('button', { name: '全画面' }).click()
  await expect(page.getByRole('complementary', { name: '詳細' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'テスト資産ツリー' })).toHaveCount(0)
})

test('外部のオリジンへ一切アクセスしない(閉域)', async ({ page }) => {
  const external: string[] = []
  page.on('request', (r) => {
    if (!r.url().startsWith('http://localhost:4173') && !r.url().startsWith('data:')) external.push(r.url())
  })
  await page.reload()
  await page.getByRole('link', { name: 'シナリオテスト' }).click()
  await expect(page.getByText('会計システム連携の完了待ち').first()).toBeVisible()
  expect(external).toEqual([])
})
