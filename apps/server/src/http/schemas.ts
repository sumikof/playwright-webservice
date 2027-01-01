import { z } from '@hono/zod-openapi'
import { type Binding, CALC_FNS, type CellValue, COMPARE_OPS, KEY_PATTERN, ROUND_MODES, type Rule, type WaitRule } from '@pws/shared'
import { name, uuid } from './kit.js'

/** 仕様の列・手順・検証と、セルの値の形。画面からの保存と、ファイルの取込で共通に使う */
export const cellValue = z
  .discriminatedUnion('k', [
    z.strictObject({ k: z.literal('unset') }),
    z.strictObject({ k: z.literal('null') }),
    z.strictObject({ k: z.literal('text'), v: z.string().max(100_000) }),
    z.strictObject({ k: z.literal('number'), v: z.string().max(400).regex(/^-?(0|[1-9]\d*)(\.\d+)?$/) }),
    z.strictObject({ k: z.literal('boolean'), v: z.boolean() }),
    z.strictObject({ k: z.literal('date'), v: z.iso.date() }),
    z.strictObject({ k: z.literal('ref'), path: z.string().max(400).regex(/^[A-Za-z][\w-]*(\.[\w-]+)+$/) }),
    z.strictObject({ k: z.literal('invalid'), raw: z.string().max(100_000), reason: z.enum(['number', 'boolean', 'date', 'select', 'ref', 'undecided']) }),
  ])
  .openapi('CellValue') satisfies z.ZodType<CellValue>

export const code = z.string().trim().regex(/^[\p{L}\p{N}_.-]{1,60}$/u, '文字、数字と _ . - を使い、60文字以内で入力してください')
export const key = z.string().regex(KEY_PATTERN, '英字で始まる英数字と _ - で入力してください')

export const sharedColumn = z.object({
  key, title: name, type: z.enum(['text', 'number', 'boolean', 'date', 'select']), required: z.boolean(), sensitive: z.boolean(),
  options: z.array(z.string().min(1).max(200)).max(200).optional(),
})
export const column = sharedColumn.extend({ role: z.enum(['input', 'expected', 'attribute']) }).openapi('Column')

const refPath = z.string().max(500).regex(/^[A-Za-z][\w-]*(\.[\w-]+)+(\.\*(\.[\w-]+)+)?$/, '参照の形式が正しくありません')
/** 計算は3段まで */
const calculated = (depth: number): z.ZodType<Binding> => {
  const plain = [z.object({ from: z.literal('const'), value: cellValue }), z.object({ from: z.literal('ref'), path: refPath })] as const
  return z.discriminatedUnion('from', depth === 0 ? [...plain] : [...plain, z.object({ from: z.literal('calc'), fn: z.enum(CALC_FNS), args: z.array(calculated(depth - 1)).min(1).max(20) })])
}
export const binding = calculated(3).openapi('Binding')
const options = z.object({
  as: z.enum(['text', 'number', 'boolean', 'date']), trim: z.boolean(), nfkc: z.boolean(), emptyEqualsNull: z.boolean(),
  round: z.object({ digits: z.number().int().min(0).max(20), mode: z.enum(ROUND_MODES) }), tolerance: z.string().regex(/^\d{1,20}(\.\d{1,20})?$/, '0以上の数値で入力してください'),
}).partial().optional()
const check = z.object({
  op: z.enum(COMPARE_OPS), actual: binding, expected: binding.optional(), to: binding.optional(), list: z.array(binding).max(200).optional(), options,
})
const field = z.string().trim().min(1, '列を選んでください').max(200)
const rows = z.object({
  rows: z.literal('equal'), actual: binding,
  expected: z.union([binding, z.object({ from: z.literal('shared'), path: z.string().max(200).regex(/^shared\.[\w-]+$/, '共通データを選んでください'), match: z.object({ column: field, value: binding }).optional() }), z.object({ from: z.literal('table'), rows: z.array(z.record(field, binding)).max(200) })]),
  columns: z.array(z.object({ actual: field, expected: field, key: z.boolean().optional(), options })).max(100), ordered: z.boolean().optional(), allowExtra: z.boolean().optional(),
})
const set = z.object({ set: z.enum(['equal', 'contains']), actual: binding, list: z.array(binding).max(1000) })
const registered = z.object({ registered: z.string().max(100), args: z.record(z.string().max(100), binding) })
const single = z.union([check, rows, set, registered])
/** 入れ子は3段まで。処理が終わらない定義を保存させない */
const nested = (depth: number): z.ZodType<Rule> => {
  if (depth === 0) return single
  const child = nested(depth - 1)
  return z.union([check, rows, set, registered, z.object({ each: z.enum(['every', 'some']), of: binding, rule: child }), z.object({ all: z.array(child).min(1).max(50) }), z.object({ any: z.array(child).min(1).max(50) }), z.object({ not: child })])
}
/** 枝の名前。式からは参照しないため、利用者の言葉で付けられる */
const branchName = z.string().trim().min(1, '枝の名前を入力してください').max(50)
const stepBase = {
  key, name, after: z.array(z.object({ key, branch: branchName.optional() })).max(50).optional().openapi({ description: '先に終わる工程。省略時は直前の工程' }), day: z.number().int().min(0).max(366).optional().openapi({ description: '営業日。D0 からの営業日数' }),
   assertions: z.array(z.object({ name, rule: nested(3), enabled: z.boolean() })).max(200),
}
const inputs = z.record(z.string().max(300), binding)
const day = z.number().int().min(0).max(366)
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '時刻は 09:30 の形で入力してください')
const waitCheck = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('datetime'), day, time }), z.object({ kind: z.literal('business_date'), day }), z.object({ kind: z.literal('batch'), key: z.string().trim().min(1, 'バッチの名前を入力してください').max(100), day }),
  z.object({ kind: z.literal('query'), operationId: z.uuid('照会を選んでください'), inputs, until: nested(3) }), z.object({ kind: z.literal('signal'), key: binding }), z.object({ kind: z.literal('manual'), label: z.string().trim().min(1, '人が確かめる内容を入力してください').max(500) }),
])
const waitRule = (depth: number): z.ZodType<WaitRule> => {
  if (depth === 0) return waitCheck
  const child = z.array(waitRule(depth - 1)).min(1, '待つ条件を追加してください').max(20)
  return z.union([waitCheck, z.object({ all: child }), z.object({ any: child })])
}
const deadline = z.object({ day, time }).optional()
export const step = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('wait'), ...stepBase, condition: waitRule(2), deadline }),
  z.object({ kind: z.literal('manual'), ...stepBase, instruction: z.string().trim().min(1, '確認する内容を入力してください').max(5000), requireComment: z.boolean(), deadline }),
  z.object({ kind: z.literal('operation'), ...stepBase, operationId: uuid, inputs: z.record(z.string().max(300), binding) }),
  z.object({ kind: z.literal('verify'), ...stepBase }),
  z.object({ kind: z.literal('set_variable'), ...stepBase, set: z.array(z.object({ name: key, value: binding })).min(1).max(50) }),
  z.object({ kind: z.literal('branch'), ...stepBase, cases: z.array(z.object({ branch: branchName, when: nested(3) })).min(1).max(20), otherwise: branchName }),
  z.object({ kind: z.literal('procedure'), ...stepBase, procedureId: uuid, inputs: z.record(z.string().max(300), binding) }),
]).openapi('Step')
export const definition = z.object({ columns: z.array(column).max(300), steps: z.array(step).max(100) })

export const values = z.record(z.string(), cellValue)
export const caseText = { code: z.string().max(200), name: z.string().max(2000), note: z.string().max(20_000), tags: z.array(z.string().max(100)).max(50) }
