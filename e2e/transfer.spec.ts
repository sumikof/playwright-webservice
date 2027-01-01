import { readFile } from 'node:fs/promises'
import { expect, type Page, test } from '@playwright/test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

const text = (v: string) => ({ k: 'text', v })
const bundle = (specs: object[]): Buffer => Buffer.from(JSON.stringify({ format: 'playwright-webservice/assets', formatVersion: 1, specs }))
const choose = (page: Page, name: string, buffer: Buffer): Promise<void> => page.getByLabel('取り込むファイル').setInputFiles({ name, mimeType: '', buffer })

test('JSONで資産を移し、Excelで直して取り込む。確かめるまで何も変えない', async ({ page }) => {
  const spec = {
    code: 'TR-01', kind: 'integration', name: '移した仕様', folder: ['移行', '受注'], steps: [],
    columns: [{ key: 'who', title: '得意先', role: 'input', type: 'text', required: false, sensitive: false }, { key: 'pin', title: '暗証番号', role: 'input', type: 'text', required: false, sensitive: true }],
    cases: Array.from({ length: 300 }, (_, i) => ({ code: `T${String(i + 1).padStart(3, '0')}`, name: `移したケース${i + 1}`, values: { who: text(`得意先${i + 1}`), pin: text('0000') } })),
  }
  await page.goto('/#asset/transfer')
  await choose(page, 'assets.json', bundle([spec]))
  const dialog = page.getByRole('dialog', { name: '取り込みの確認' })
  await expect(dialog.getByRole('table', { name: '種類ごとの件数' }).getByRole('row', { name: /^ケース/ })).toContainText('300')
  await expect(dialog.getByRole('table', { name: '変更の一覧' })).not.toContainText('0000')
  await dialog.getByRole('button', { name: 'やめる' }).click()
  await choose(page, 'assets.json', bundle([spec]))
  await dialog.getByRole('button', { name: '302件を取り込む' }).click()
  await expect(page.getByText('取り込みました。')).toBeVisible()

  await page.getByRole('button', { name: '仕様を選ぶ…' }).click()
  const picker = page.getByRole('dialog', { name: '出力する仕様を選ぶ' })
  await picker.getByLabel('検索').fill('TR-01')
  await picker.getByLabel(/移した仕様/).check()
  await picker.getByRole('button', { name: '1件の仕様に絞る' }).click()
  for (const name of ['共通データ', '要求・観点', 'スイート', 'テスト計画']) await page.getByRole('group', { name: '出力する種類' }).getByLabel(name).uncheck()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Excel で出力' }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^SALES_資産_[\d-]+\.xlsx$/)
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/transfer.png` })

  // Excel で直した代わりに、シートの中の値を書き換える
  const parts = unzipSync(await readFile(await file.path()))
  expect(Object.values(parts).some((p) => strFromU8(p).includes('0000<'))).toBe(false)
  const edited = (from: string, to: string): Buffer => Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, k.endsWith('.xml') ? strToU8(strFromU8(v).replaceAll(from, to)) : v]))))
  await choose(page, 'edited.xlsx', edited('>得意先7<', '>直した得意先<'))
  await expect(dialog.getByRole('table', { name: '変更の一覧' }).getByRole('row')).toHaveCount(2)
  await expect(dialog.getByRole('row', { name: /T007/ })).toContainText('得意先7直した得意先')
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/transfer-confirm.png` })
  await dialog.getByRole('button', { name: '1件を取り込む' }).click()
  await expect(page.getByText('取り込みました。')).toBeVisible()

  // 同じファイルの元の内容は、出力した後の変更として、上書きするかを選ばせる
  await choose(page, 'again.xlsx', edited('>得意先7<', '>別の得意先<'))
  const submit = dialog.getByRole('button', { name: '1件を取り込む' })
  await expect(submit).toBeDisabled()
  await dialog.getByLabel(/出力した後に画面で変更された1件も/).check()
  await expect(submit).toBeEnabled()
  await dialog.getByRole('button', { name: 'やめる' }).click()

  await choose(page, 'bad.xlsx', edited('>T008<', '>T009<'))
  const reason = page.getByRole('region', { name: '取り込めない理由' })
  await expect(reason).toContainText('TR-01')
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/transfer-error.png` })
  await choose(page, 'memo.xlsx', Buffer.from('a,b'))
  await expect(reason).toContainText('memo.xlsx')
})
