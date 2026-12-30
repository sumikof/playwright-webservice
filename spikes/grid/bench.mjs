// 使い方: npm run build && npm run preview & ; npm run bench
import { chromium } from 'playwright'
import { writeFileSync } from 'node:fs'
const CELL = { own: [130, 60], glide: [120, 60], ag: [180, 60], revo: [140, 60] }
const out = {}
const paste = (rows, cols) => Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => `貼${r}-${c}`).join('\t')).join('\r\n')
for (const g of ['own', 'glide', 'ag', 'revo']) {
  const runs = []
  let feature = {}
  for (let n = 0; n < 5; n++) {
    const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => console.error(g, e.message.slice(0, 200)))
    await page.goto(`http://localhost:4510/?g=${g}`)
    await page.waitForFunction(() => window.bench?.ready)
    const mount = await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(performance.now() - performance.getEntriesByName('mount-start')[0].startTime)))))
    await page.waitForTimeout(800)
    // スクロール: 毎フレームwheelを送り、フレーム間隔を測る
    await page.mouse.move(600, 400)
    const frames = page.evaluate(() => new Promise((res) => { const d = []; let p = performance.now(); const t0 = p; const f = (t) => { d.push(t - p); p = t; t - t0 < 3000 ? requestAnimationFrame(f) : res(d.slice(2)) }; requestAnimationFrame(f) }))
    for (let i = 0; i < 90; i++) { await page.mouse.wheel(i % 3 === 2 ? 60 : 0, 700); await page.waitForTimeout(30) }
    const d = (await frames).sort((a, b) => a - b)
    const dom = await page.evaluate(() => document.querySelectorAll('*').length)
    const heap = await page.evaluate(() => performance.memory.usedJSHeapSize / 1e6)
    const at = (q) => +d[Math.floor(d.length * q)].toFixed(1)
    // 100行×10列の貼り付け
    await page.reload(); await page.waitForFunction(() => window.bench?.ready); await page.waitForTimeout(800)
    await page.evaluate((t) => navigator.clipboard.writeText(t), paste(100, 10))
    const [x, y] = CELL[g]
    await page.mouse.click(x + 110, y + 24); await page.waitForTimeout(150)
    const t0 = Date.now()
    await page.keyboard.press('Control+v')
    const pasted = await page.waitForFunction(() => { for (let c = 0; c < 6; c++) for (let r = 0; r < 6; r++) if (window.bench.get(r, c) === '貼0-0' && window.bench.get(r + 99, c + 9) === '貼99-9') return true; return false }, null, { timeout: 4000 }).then(() => Date.now() - t0, () => null)
    runs.push({ mount, p50: at(0.5), p95: at(0.95), max: at(0.999), dom, heap, pasted })
    if (n === 0) {
      await page.reload(); await page.waitForFunction(() => window.bench?.ready); await page.waitForTimeout(800)
      // IME: 選択直後に編集可能要素がフォーカスされていなければ、変換の1打目が失われる
      await page.mouse.click(x + 110, y + 24); await page.waitForTimeout(200)
      const editableFocus = await page.evaluate(() => { let a = document.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; return { tag: a?.tagName, editable: !!a && (a.isContentEditable || /^(INPUT|TEXTAREA)$/.test(a.tagName)) } })
      const cdp = await ctx.newCDPSession(page)
      const before = await page.evaluate(() => Array.from({ length: 6 }, (_, r) => Array.from({ length: 6 }, (_, c) => window.bench.get(r, c))))
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 229, key: 'Process', code: 'KeyJ' })
      await cdp.send('Input.imeSetComposition', { text: 'じ', selectionStart: 1, selectionEnd: 1 }).catch(() => {})
      await cdp.send('Input.imeSetComposition', { text: 'じゅちゅう', selectionStart: 5, selectionEnd: 5 }).catch(() => {})
      await cdp.send('Input.insertText', { text: '受注' }).catch(() => {})
      await page.waitForTimeout(100); await page.keyboard.press('Enter'); await page.waitForTimeout(300)
      const ime = await page.evaluate((b) => { for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) { const v = window.bench.get(r, c); if (v !== b[r][c]) return v } return null }, before)
      feature = { editableFocus, imeResult: ime }
    }
    await browser.close()
  }
  const med = (k) => { const a = runs.map((r) => r[k]).filter((v) => v !== null).sort((a, b) => a - b); return a.length ? +a[Math.floor(a.length / 2)].toFixed(1) : null }
  out[g] = { mountMs: med('mount'), frameP50: med('p50'), frameP95: med('p95'), frameMax: med('max'), domNodes: med('dom'), heapMB: med('heap'), paste100x10Ms: med('pasted'), ...feature }
  console.log(g, JSON.stringify(out[g]))
}
writeFileSync('results.json', JSON.stringify(out, null, 2))
