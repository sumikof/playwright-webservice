import { z } from '@hono/zod-openapi'
import type { StepDef } from '@pws/shared'
import { caseText, code, column, key, sharedColumn, values } from '../../http/schemas.js'

/**
 * 資産を1つにまとめた形。IDではなくコードで互いを参照するため、別のプロジェクトへも移せる。
 * JSON はこの形のまま、Excel はこの形と相互に変換する。
 * 書かれていない項目は「変えない」。一覧にない資産も消さない。
 */
export const FORMAT = 'playwright-webservice/assets'
const id = z.uuid().optional()
const identity = { id, /** 出力したときの版。その後に変わったことを知らせるために使う */ version: z.number().int().optional(), /** 取り込んだファイルの中の場所 */ at: z.string().max(300).optional() }
const name = z.string().trim().min(1, '入力してください').max(200)
const day = z.iso.date('日付は 2026-10-01 の形で入力してください')
const text = (max: number) => z.string().max(max)
/** ケースの指定。case はケースID。ケースIDのないケースは、内部のIDで指す */
const ref = z.object({ spec: code, case: text(200), at: identity.at })
/** keep は、伏せたか長すぎて書き出せなかった列。今の値を残す */
const keep = z.array(z.string()).optional()
/** Excel の表記のままの値。列の定義が決まってから読む */
const raw = z.record(z.string(), z.string()).optional()
const row = { ...identity, values: values.default({}), raw, keep }

const bundleCase = z.object({ ...row, ...z.object(caseText).partial().shape })
const spec = z.object({
  ...identity, kind: z.enum(['integration', 'scenario', 'procedure']).optional(), code, name: name.optional(), folder: z.array(name).max(20).optional(), description: text(20_000).optional(), tags: caseText.tags.optional(),
  /** steps があるときだけ、列の定義も変える。ケースだけのときは、値の読み方に使う */
  columns: z.array(column).max(300).optional(),
  /** 操作は「システム:種類:操作ID」、共通手順は仕様ID で指す。中身は、参照を解決してから調べる */
  steps: z.array(z.looseObject({ key: z.string(), name: z.string(), kind: z.string(), at: z.string().optional() })).max(100).optional(),
  cases: z.array(bundleCase).max(20_000).optional(),
})
const shared = z.object({
  ...identity, code: key, name: name.optional(), columns: z.array(sharedColumn).max(300).optional(),
  rows: z.array(z.object({ ...row, key: z.string().trim().regex(/^[\w-]{1,100}$/, '行の名前は、英数字と _ - を使い、100文字以内で入力してください'), environment: text(200).nullable().optional() })).max(20_000).optional(),
})
export const bundleSchema = z.object({
  format: z.literal(FORMAT, 'このシステムで出力したファイルではありません'), formatVersion: z.literal(1, '新しい版で出力したファイルは取り込めません'),
  /** 一部だけを書いた表から作ったもの。書かれていない工程と列は残す */ partial: z.boolean().default(false),
  specs: z.array(spec).max(5000).default([]), shared: z.array(shared).max(1000).default([]),
  requirements: z.array(z.object({ ...identity, code, title: name.optional(), body: text(10_000).optional(), parent: code.nullable().optional(), excludedReason: z.string().trim().min(1).max(500).nullable().optional() })).max(5000).default([]),
  conditions: z.array(z.object({ ...identity, code, title: name.optional(), technique: z.string().trim().min(1).max(100).nullable().optional(), requirement: code.nullable().optional(), spec: code.nullable().optional(), excludedReason: z.string().trim().min(1).max(500).nullable().optional(), cases: z.array(ref).max(20_000).optional() })).max(5000).default([]),
  suites: z.array(z.object({ ...identity, code, name: name.optional(), /** case が null なら、その仕様の全ケース */ items: z.array(ref.extend({ case: text(200).nullable() })).max(20_000).optional() })).max(1000).default([]),
  plans: z.array(z.object({
    ...identity, code, name: name.optional(), environment: text(200).optional(), targetBuild: text(200).nullable().optional(), maxConcurrency: z.number('1〜100の整数で入力してください').int('1〜100の整数で入力してください').min(1, '1〜100の整数で入力してください').max(100, '1〜100の整数で入力してください').nullable().optional(), startsOn: day.nullable().optional(), endsOn: day.nullable().optional(),
    items: z.array(ref.extend({ assignee: text(200).nullable().optional(), plannedOn: day.nullable().optional(), version: identity.version })).max(20_000).optional(),
  })).max(1000).default([]),
})
export type Bundle = z.output<typeof bundleSchema>
export type BundleInput = z.input<typeof bundleSchema>
export type BundleSpec = Bundle['specs'][number]
export type BundleCase = NonNullable<BundleSpec['cases']>[number]
export type RawStep = NonNullable<BundleSpec['steps']>[number]
export const SECTIONS = ['specs', 'cases', 'shared', 'requirements', 'suites', 'plans'] as const
export type Section = (typeof SECTIONS)[number]

/** 手順の中の、操作と共通手順の指定だけを書き換える。入力の項目名が同じでも、その値は文字ではないため変わらない */
export function mapRefs(value: unknown, to: (kind: 'operationId' | 'procedureId', v: string) => string): unknown {
  if (Array.isArray(value)) return value.map((v) => mapRefs(v, to))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, (k === 'operationId' || k === 'procedureId') && typeof v === 'string' ? to(k, v) : mapRefs(v, to)]))
}
export const toRaw = (steps: readonly StepDef[], to: Parameters<typeof mapRefs>[1]): RawStep[] => mapRefs(steps, to) as RawStep[]

/** 伏せた値と、長すぎて書き出せない値の印。取り込むときは、今の値を残す */
export const TOO_LONG = '（長すぎるため省略。取り込んでも変わりません）'
/** 保管済みの仕様との結び付き。取り込んでも変えない */
export const KEPT_SPEC = '（保管済みの仕様。取り込んでも変わりません）'
export const FOLDER_SEPARATOR = ' > '
