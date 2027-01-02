import type { GenerationMethod } from '@pws/shared'

/** 作り方の名前 */
export const METHOD_TEXT: Record<GenerationMethod, string> = { boundary: '境界値', equivalence: '同値分割', decision_table: 'デシジョンテーブル', all_combinations: '全組合せ', pairwise: 'ペアワイズ', state_transition: '状態遷移' }
