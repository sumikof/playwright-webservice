import type { Value } from './scope.js'
import { compareDecimal, formatDecimal, multiply, normalize, parseDecimal, roundDecimal } from './decimal.js'

/** 実測が期待に合えば undefined、合わなければ理由。使えない値は throw する */
type Verifier = (args: Record<string, string>) => string | undefined
export class BadArgument extends Error {}

const numeric = (name: string, v: string) => {
  const d = parseDecimal(v.replaceAll(',', ''))
  if (!d) throw new BadArgument(`${name}「${v}」を数値として読めません`)
  return d
}

/** 名前と引数の説明は、画面と共用するため packages/shared の REGISTERED に置く。追加の手順は docs/design/value-rules.md */
export const VERIFIERS: Record<string, Verifier> = {
  checkDigit({ value }) {
    if (!/^\d{2,50}$/.test(value!)) return '数字だけの番号ではありません'
    const digits = [...value!].map(Number)
    const given = digits.pop()!
    const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0)
    const expected = (10 - (sum % 10)) % 10
    return given === expected ? undefined : `検査数字が合いません（計算 ${expected}、実際 ${given}）`
  },
  consumptionTax({ net, rate, rounding, tax }) {
    const mode = ({ 切捨て: 'down', 四捨五入: 'halfUp', 切上げ: 'up' } as const)[rounding!]
    if (!mode) throw new BadArgument('端数は、切捨て・四捨五入・切上げのどれかにしてください')
    const product = multiply(numeric('税抜金額', net!), numeric('税率', rate!))
    const expected = roundDecimal({ n: product.n, s: product.s + 2 }, 0, mode)
    return compareDecimal(expected, numeric('税額', tax!)) === 0 ? undefined : `税額が合いません（計算 ${formatDecimal(normalize(expected))}、実際 ${tax}）`
  },
}

export const asText = (v: Value): string | undefined => (v.k === 'text' || v.k === 'number' || v.k === 'date' ? v.v : undefined)
