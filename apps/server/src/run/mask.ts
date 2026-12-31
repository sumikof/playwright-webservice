import { MASK } from '../verify/evaluate.js'

/** これより短い値は、無関係な文字まで隠してしまうため置き換えない */
const MIN_LENGTH = 4

/** 保存・表示する前に、実行で使った機密の値を置き換える。DBに保存できない文字も取り除く */
export function masker(values: Iterable<string>): <T>(data: T) => T {
  // 長いものから置き換え、短い値が長い値の一部だけを隠すのを防ぐ
  const secrets = [...new Set(values)].filter((v) => v.length >= MIN_LENGTH).sort((a, b) => b.length - a.length)
  const text = (s: string): string => secrets.reduce((acc, v) => acc.replaceAll(v, MASK), s).replaceAll('\u0000', '')
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return text(v)
    if (typeof v === 'number') return secrets.includes(String(v)) ? MASK : v
    if (Array.isArray(v)) return v.map(walk)
    if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)]))
    return v
  }
  return <T>(data: T) => walk(data) as T
}
