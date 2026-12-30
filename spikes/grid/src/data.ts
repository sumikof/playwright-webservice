export const ROWS = 10_000
export const COLS = 40
export const COL_KEYS = Array.from({ length: COLS }, (_, i) => `c${i}`)
export const title = (i: number) => `項目${i}`
/** 日本語・数値・先頭ゼロ・長文を混ぜる */
export const value = (r: number, c: number): string =>
  c === 0 ? `TC-${String(r + 1).padStart(5, '0')}` : c % 4 === 1 ? `受注登録 ${r}-${c}` : c % 4 === 2 ? String((r * c) % 10007) : c % 4 === 3 ? String(r).padStart(8, '0') : '境界値の確認。長い備考を含む行の表示を確かめる'
declare global { interface Window { bench: { get(r: number, c: number): string; ready: boolean } } }
