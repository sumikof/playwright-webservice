import type { ControlIntent, StepStatus, Verdict } from '@pws/shared'

// 【モック】業務シナリオ画面の評価用データ
export interface ScenarioStep {
  id: string
  day: number
  name: string
  kind: '操作' | '検証' | '待機' | '手動確認' | '共通手順'
  status: StepStatus
  verdict: Verdict
  outputs: string[]
  /** 入力項目 → 参照元(steps.<id>.<出力>)。空文字は未割当 */
  inputs: Record<string, string>
  wait?: { reason: string; conditions: { text: string; met: boolean }[]; checkedAt: string; source: string }
  plannedAt: string
  finishedAt?: string
  reason?: string
}

export interface BusinessDay {
  offset: number
  businessDate: string
  realDate: string
}

export const DAYS: BusinessDay[] = [
  { offset: 0, businessDate: '2027-01-29（金）', realDate: '2026-12-28（月）' },
  { offset: 1, businessDate: '2027-02-01（月）', realDate: '2026-12-29（火）' },
  { offset: 2, businessDate: '2027-02-02（火）', realDate: '2027-01-05（火）予定' },
]

export const STEPS: ScenarioStep[] = [
  { id: 'order', day: 0, name: '受注登録', kind: '操作', status: 'COMPLETED', verdict: 'PASS', outputs: ['orderId'], inputs: { 得意先: '', 数量: '' }, plannedAt: '12/28 10:00', finishedAt: '12/28 10:02' },
  { id: 'orderCheck', day: 0, name: '登録確認（画面・DB）', kind: '検証', status: 'COMPLETED', verdict: 'PASS', outputs: [], inputs: { 受注番号: 'order.orderId' }, plannedAt: '12/28 10:02', finishedAt: '12/28 10:02' },
  { id: 'nightly', day: 0, name: '日次バッチの完了待ち', kind: '待機', status: 'COMPLETED', verdict: 'SKIP', outputs: [], inputs: {}, plannedAt: '12/28 夜間', finishedAt: '12/29 06:14' },
  { id: 'ship', day: 1, name: '出荷入力', kind: '操作', status: 'COMPLETED', verdict: 'PASS', outputs: ['shipId'], inputs: { 受注番号: 'order.orderId' }, plannedAt: '12/29 09:00', finishedAt: '12/29 09:05' },
  {
    id: 'link', day: 1, name: '会計システム連携の完了待ち', kind: '待機', status: 'WAITING', verdict: 'PENDING', outputs: [], inputs: {}, plannedAt: '12/29 夜間',
    wait: {
      reason: '3条件のうち1件が未成立です',
      conditions: [{ text: '環境の業務日付が 2027-02-02 以降', met: true }, { text: '連携バッチ ACC010 が正常終了', met: true }, { text: '会計DBに受注番号の仕訳が存在', met: false }],
      checkedAt: '12/30 21:50', source: '名前付きクエリ journal-by-order',
    },
  },
  { id: 'sales', day: 2, name: '売上照合', kind: '検証', status: 'BLOCKED', verdict: 'PENDING', outputs: [], inputs: { 受注番号: 'order.orderId', 出荷番号: 'ship.shipId' }, plannedAt: '1/5 10:00' },
  { id: 'close', day: 2, name: '帳票の目視確認', kind: '手動確認', status: 'BLOCKED', verdict: 'PENDING', outputs: [], inputs: { 出荷番号: '' }, plannedAt: '1/5 11:00' },
]

export interface Pattern {
  id: string
  name: string
  intent: ControlIntent
  /** 引継ぎ変数。完了した工程の出力だけが入る */
  variables: Record<string, string>
  steps: ScenarioStep[]
}

const uncertain = STEPS.map((s, i): ScenarioStep => {
  if (s.id === 'ship') return { ...s, status: 'RECONCILE', verdict: 'PENDING', finishedAt: '', reason: '出荷入力の送信後に応答が途切れました。登録済みの可能性があるため、自動では再送しません' }
  const { wait: _, ...rest } = s
  return i > 3 ? { ...rest, status: 'BLOCKED', verdict: 'PENDING' } : s
})

export const PATTERNS: Pattern[] = [
  { id: 'p1', name: '正常受注', intent: 'RUN', variables: { 'order.orderId': 'O-20270129-0042', 'ship.shipId': 'S-0107' }, steps: STEPS },
  { id: 'p2', name: '分割出荷（結果不明あり）', intent: 'RUN', variables: { 'order.orderId': 'O-20270129-0043' }, steps: uncertain },
]
