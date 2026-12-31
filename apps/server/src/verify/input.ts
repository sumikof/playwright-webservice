import type { Binding } from '@pws/shared'
import type { JsonSchema } from '../engine/contract.js'
import { describe, MASK } from './evaluate.js'
import type { Resolved, Value } from './scope.js'

export interface InputIssue { level: 'error' | 'warning'; field: string; message: string }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export interface InputField { path: string; schema: JsonSchema; required: boolean }

/** 契約の入力項目。入れ子は末端の項目まで開く。必須は、親も含めてすべて必須のときだけ */
export function inputFields(schema: unknown, prefix = '', parentRequired = true): InputField[] {
  if (!isObject(schema) || !isObject(schema.properties)) return []
  const required = Array.isArray(schema.required) ? schema.required : []
  return Object.entries(schema.properties).flatMap(([key, child]) => {
    if (key === '__proto__') return []
    const s = isObject(child) ? child : {}
    const path = prefix ? `${prefix}.${key}` : key
    const must = parentRequired && required.includes(key)
    return isObject(s.properties) ? inputFields(s, path, must) : [{ path, schema: s, required: must }]
  })
}

const REJECT = Symbol('reject')
/** セルの値を、契約の型に合わせたJSONの値にする */
function toJson(value: Exclude<Value, { k: 'unset' }>, schema: JsonSchema, shown: string): { json: unknown } | { error: string } {
  if (value.k === 'invalid') return { error: '入力エラーがあります' }
  if (value.k === 'null') return schema.nullable === true || schema.type === undefined ? { json: null } : { error: 'この項目は NULL を受け付けません' }
  const result = ((): unknown => {
    switch (schema.type) {
      case 'string':
        return value.k === 'json' ? REJECT : String(value.v)
      case 'number':
      case 'integer':
        return value.k === 'number' ? Number(value.v) : REJECT
      case 'boolean':
        return value.k === 'boolean' ? value.v : REJECT
      case 'array':
        return Array.isArray(value.v) ? value.v : REJECT
      case 'object':
        return isObject(value.v) ? value.v : REJECT
      default:
        return value.k === 'number' ? Number(value.v) : value.v
    }
  })()
  const TYPE: Record<string, string> = { number: '数値', integer: '整数', boolean: 'true/false', array: '配列', object: 'オブジェクト', string: '文字' }
  if (result === REJECT) return { error: `この項目は${TYPE[schema.type as string]}だけを受け付けます（値 ${shown}）` }
  return { json: result }
}

/** 数値を倍精度にしても、書かれた値と変わらないか */
const isExact = (text: string): boolean => {
  const n = Number(text)
  const [int = '', frac = ''] = text.replace('-', '').split('.')
  const digits = (int + frac).replace(/^0+/, '').replace(/0+$/, '')
  return Number.isFinite(n) && digits.length <= 15
}

/** 境界の外を試すことがあるため、範囲や選択肢の違反は警告にとどめる */
function constraints(json: unknown, schema: JsonSchema): string | undefined {
  if (Array.isArray(schema.enum) && json !== null && !schema.enum.includes(json)) return `契約の選択肢（${schema.enum.join('・')}）にない値です`
  if (typeof json === 'number') {
    if (schema.type === 'integer' && !Number.isInteger(json)) return '契約は整数だけを受け付けます'
    const { minimum: min, maximum: max } = schema as { minimum?: number; maximum?: number }
    if ((min !== undefined && json < min) || (max !== undefined && json > max)) return `契約の範囲（${min ?? ''}〜${max ?? ''}）の外です`
  }
  if (typeof json === 'string') {
    const { minLength: min, maxLength: max } = schema as { minLength?: number; maxLength?: number }
    if ((min !== undefined && json.length < min) || (max !== undefined && json.length > max)) return `契約の文字数（${min ?? 0}〜${max ?? ''}）の外です`
  }
  return undefined
}

export interface BuiltInput { input: Record<string, unknown>; /** 機密の項目 */ sensitive: string[]; issues: InputIssue[]; /** まだ決まらない項目がある */ deferred: boolean }

/** 操作へ送る入力を組み立てる。未設定の項目は送らない */
export function buildInput(inputs: Readonly<Record<string, Binding>>, contract: unknown, resolve: (b: Binding) => Resolved): BuiltInput {
  const out: BuiltInput = { input: {}, sensitive: [], issues: [], deferred: false }
  const fields = inputFields(contract)
  const add = (level: InputIssue['level'], field: string, message: string): void => void out.issues.push({ level, field, message })
  for (const path of Object.keys(inputs)) if (!fields.some((f) => f.path === path)) add('error', path, 'この環境の操作には、この入力項目がありません')
  for (const { path, schema, required } of fields) {
    const binding = Object.hasOwn(inputs, path) ? inputs[path] : undefined
    const r = binding && resolve(binding)
    if (r?.state === 'missing') { add('error', path, r.message); continue }
    if (r?.state === 'deferred') { out.deferred = true; continue }
    if (!r || r.value.k === 'unset') {
      if (required) add('error', path, binding ? '必須の入力が未設定です' : '必須の入力に値が割り当てられていません')
      continue
    }
    if (r.sensitive) out.sensitive.push(path)
    if (r.value.k === 'number' && schema.type !== 'string' && !isExact(r.value.v)) { add('error', path, '桁数が多く、正確に送れません。操作側で文字として受け取る必要があります'); continue }
    const v = toJson(r.value, schema, r.sensitive ? MASK : describe(r.value))
    if ('error' in v) { add('error', path, v.error); continue }
    const warning = constraints(v.json, schema)
    if (warning) add('warning', path, warning)
    const keys = path.split('.')
    let at = out.input
    for (const k of keys.slice(0, -1)) at = (Object.hasOwn(at, k) ? at[k] : (at[k] = {})) as Record<string, unknown>
    at[keys.at(-1)!] = v.json
  }
  return out
}
