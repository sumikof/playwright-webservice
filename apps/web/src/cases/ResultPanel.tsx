import { formatCell, UNSET } from '@pws/shared'
import { type ReactNode, useState } from 'react'
import { VerdictBadge } from '../Verdict'
import { type CaseRow, isStale } from './store'

const TABS = ['期待値・実測値', '証跡', 'ログ', '試行履歴'] as const

/** 【モック】結果・証跡の配置と情報量を確認するための表示。値は架空 */
export function ResultPanel({ row }: { row: CaseRow }): ReactNode {
  const [tab, setTab] = useState<(typeof TABS)[number]>(TABS[0])
  const cell = (k: string): string => formatCell(row.executedCells?.[k] ?? UNSET) || '（未設定）'
  const failed = row.latest === 'FAIL'
  const checks = [
    { name: '画面メッセージ', rule: '一致', expected: cell('expCode'), actual: cell('expCode'), ok: true },
    { name: '受注テーブル登録件数', rule: '件数一致', expected: cell('expRows'), actual: failed ? '2' : cell('expRows'), ok: !failed },
    { name: '登録された数量', rule: '一致', expected: cell('expQty'), actual: cell('expQty'), ok: true },
  ]
  const executed = row.attempts > 0
  return (
    <div className="result">
      <div className="tabs" role="tablist">
        {TABS.map((t) => <button key={t} role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{t}</button>)}
        <span className="push"><VerdictBadge verdict={row.latest} running={row.running} stale={isStale(row)} /></span>
        <span className="muted">{executed ? `${row.executedAt}　試行${row.attempts}回　初回 ${row.first}` : 'まだ実行していません'}</span>
      </div>
      <div className="result-body">
        {!executed ? <p className="empty">実行すると、期待値と実測値の差、証跡、ログがここに表示されます</p>
          : tab === '期待値・実測値' ? (
            row.latest === 'ERROR'
              ? <p className="errbox"><b>実行エラー</b>　対象画面に接続できませんでした。検証は行っていません（モック）</p>
              : <table>
                  <thead><tr><th>判定</th><th>検証</th><th>ルール</th><th>期待値</th><th>実測値</th></tr></thead>
                  <tbody>{checks.map((c) => (
                    <tr key={c.name} className={c.ok ? '' : 'bad'}>
                      <td><VerdictBadge verdict={c.ok ? 'PASS' : 'FAIL'} /></td><td>{c.name}</td><td>{c.rule}</td><td>{c.expected}</td><td>{c.actual}</td>
                    </tr>))}</tbody>
                </table>
          ) : tab === '証跡' ? (
            <div className="evidence">
              <figure><svg viewBox="0 0 320 180" role="img" aria-label="モック画像"><rect width="320" height="180" className="shot" /><text x="160" y="94" textAnchor="middle">モック画像</text></svg><figcaption>01-登録画面.png</figcaption></figure>
              <dl>
                <dt>DB検索結果</dt><dd>orders.json（1行）</dd>
                <dt>Trace</dt><dd>{row.latest === 'PASS' ? '取得なし（失敗時のみ取得）' : '保留: 機密を含む可能性があるため保存していません'}</dd>
              </dl>
            </div>
          ) : tab === 'ログ' ? <pre>{'10:02:11 受注登録画面を開く      76ms\n10:02:11 明細を入力             163ms\n10:02:11 登録ボタンを押す        22ms\n（モック）'}</pre>
          : <table><thead><tr><th>試行</th><th>判定</th></tr></thead><tbody>{Array.from({ length: row.attempts }, (_, i) => (
              <tr key={i}><td>{i + 1}回目{i === 0 && '（初回）'}{i === row.attempts - 1 && '（最新）'}</td><td>{i === 0 ? <VerdictBadge verdict={row.first} /> : i === row.attempts - 1 ? <VerdictBadge verdict={row.latest} /> : '—'}</td></tr>))}</tbody></table>}
      </div>
    </div>
  )
}
