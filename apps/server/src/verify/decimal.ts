import type { RoundMode } from '@pws/shared'

/** 10進数。浮動小数点を使わず、n × 10^-s で持つ */
export interface Decimal { n: bigint; s: number }

const FORMAT = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/
export function parseDecimal(text: string): Decimal | undefined {
  const m = FORMAT.exec(text)
  if (!m) return undefined
  const frac = m[3] ?? ''
  const n = BigInt(m[2]! + frac) * (m[1] === '-' ? -1n : 1n)
  const s = frac.length - Number(m[4] ?? 0)
  return s >= 0 ? { n, s } : { n: n * 10n ** BigInt(-s), s: 0 }
}

const align = (a: Decimal, b: Decimal): [bigint, bigint, number] => {
  const s = Math.max(a.s, b.s)
  return [a.n * 10n ** BigInt(s - a.s), b.n * 10n ** BigInt(s - b.s), s]
}
export function compareDecimal(a: Decimal, b: Decimal): number {
  const [x, y] = align(a, b)
  return x < y ? -1 : x > y ? 1 : 0
}
const abs = (n: bigint): bigint => (n < 0n ? -n : n)
export function distance(a: Decimal, b: Decimal): Decimal {
  const [x, y, s] = align(a, b)
  return { n: abs(x - y), s }
}

/** 負の数は絶対値で丸めて符号を戻す(down = 0に近い方、up = 0から遠い方) */
export function roundDecimal(d: Decimal, digits: number, mode: RoundMode): Decimal {
  if (d.s <= digits) return d
  const unit = 10n ** BigInt(d.s - digits)
  const [q, r] = [abs(d.n) / unit, abs(d.n) % unit]
  const half = r * 2n
  const up = r > 0n && (mode === 'up' || (mode === 'halfUp' && half >= unit) || (mode === 'halfEven' && (half > unit || (half === unit && q % 2n === 1n))))
  const n = up ? q + 1n : q
  return { n: d.n < 0n ? -n : n, s: digits }
}
export function formatDecimal({ n, s }: Decimal): string {
  const text = abs(n).toString().padStart(s + 1, '0')
  return (n < 0n ? '-' : '') + (s === 0 ? text : `${text.slice(0, -s)}.${text.slice(-s)}`)
}
