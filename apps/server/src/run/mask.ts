import { MASK } from '../verify/evaluate.js'

/** これより短い値は、無関係な文字まで隠してしまうため置き換えない */
const MIN_LENGTH = 4

/** 接続先が値を書き換えて返すときの、よくある形 */
function variants(v: string): string[] {
  const html = v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  // 対になっていないサロゲートは URL 形式にできない
  const url = v.isWellFormed() ? encodeURIComponent(v) : v
  const number = /^-?\d+(\.\d+)?$/.test(v) && !/^-?0\d/.test(v) ? [String(Number(v))] : []
  return [v, JSON.stringify(v).slice(1, -1), url, url.replaceAll('%20', '+'), new URLSearchParams([['', v]]).toString().slice(1), html, html.replaceAll('"', '&quot;').replaceAll("'", '&#39;'), ...number]
}

/** 保存・表示する前に、実行で使った機密の値を置き換える。DBに保存できない文字も取り除く */
export function masker(values: Iterable<string>): <T>(data: T) => T {
  // 長いものから置き換え、短い値が長い値の一部だけを隠すのを防ぐ
  const secrets = [...new Set([...values].flatMap(variants))].filter((v) => v.length >= MIN_LENGTH).sort((a, b) => b.length - a.length)
  const numbers = new Set(secrets.filter((v) => /^-?\d+(\.\d+)?$/.test(v)).map(Number))
  const text = (s: string): string => secrets.reduce((acc, v) => acc.replaceAll(v, MASK), s).replaceAll('\u0000', '').toWellFormed()
  return <T>(data: T) => walk(data, text, (n) => (numbers.has(n) ? MASK : n)) as T
}

function walk(v: unknown, text: (s: string) => string, number: (n: number) => unknown): unknown {
  if (typeof v === 'string') return text(v)
  if (typeof v === 'number') return number(v)
  if (Array.isArray(v)) return v.map((x) => walk(x, text, number))
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x, text, number)]))
  return v
}

// eslint-disable-next-line no-control-regex
export const plainText = (s: string): string => s.replaceAll(/\u001b\[[0-9;]*m/g, '')

/** ケースの値のうち、文字として現れうるもの */
export const plainOf = (v: unknown): string[] => (typeof v === 'object' && v !== null && 'v' in v && typeof v.v !== 'object' ? [String(v.v)] : [])

/** 何を伏せるべきか分からないときは、項目名のほかをすべて伏せる */
export const maskAll = <T>(data: T): T => {
  if (typeof data === 'string') return '（秘密値を復号できないため、内容を表示できません）' as T
  if (Array.isArray(data)) return data.map(maskAll) as T
  if (typeof data === 'object' && data !== null) return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, maskAll(v)])) as T
  return (typeof data === 'number' ? 0 : data) as T
}
