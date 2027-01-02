import type { ConditionState, Outcome } from './coverage.js'
import type { CompareOp, StepDef } from './definition.js'
import type { Verdict } from './execution-state.js'

/** 画面と、出力するファイルで、同じ言葉を使うための表記 */
export const STEP_KIND_TEXT: Record<StepDef['kind'], string> = { operation: '操作', verify: '検証', set_variable: '値の設定', branch: '分岐', wait: '待機', manual: '人の確認', procedure: '共通手順' }
export const OP_TEXT: Record<CompareOp, string> = {
  eq: '等しい', ne: '等しくない', lt: 'より小さい', lte: '以下', gt: 'より大きい', gte: '以上', between: '範囲内', contains: 'を含む', notContains: 'を含まない', startsWith: 'で始まる', matches: '正規表現に合う',
  isNull: 'NULLである', isNotNull: 'NULLでない', isEmpty: '空文字である', isNotEmpty: '空文字でない', isBlank: 'NULLか空文字', isNotBlank: '値がある', in: '候補のどれか',
}
export const CAUSE_TEXT = { product_defect: '製品の不具合', case_defect: 'テストケースの誤り', automation_defect: '自動化の誤り', data_defect: 'テストデータの誤り', environment: '環境の問題', external_system: '外部システムの問題', investigating: '調査中' } as const
export type FailureCause = keyof typeof CAUSE_TEXT
export const VERDICT_TEXT = (v: Verdict): string => (v === 'PENDING' ? '未実行' : v)
export const CONDITION_STATE_TEXT: Record<ConditionState, string> = { undesigned: '未設計', failed: '失敗', review: '要確認', open: '未実行あり', verified: '検証済み', excluded: '対象外' }
export const OUTCOME_TEXT: Record<Outcome, string> = { pass: '合格', fail: '不合格・エラー', review: '要確認', stale: '編集後に未実行', none: '未実行', skip: '確かめない' }
