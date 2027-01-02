# 開発進捗

| Phase | 状態 | ブランチ |
|---|---|---|
| 0 基本設計・UX | 完了（利用者承認 2026-12-31） | `test` に統合 |
| 1 結合テスト | 完了（統合の承認 2026-12-31） | `test` に統合 |
| 2 業務シナリオ | 完了（統合の承認 2027-01-01。[完了報告](phase-2/report.md)） | `test` に統合 |
| 3 設計・品質 | 完了（統合の承認 2027-01-01。[完了報告](phase-3/report.md)） | `test` に統合 |
| 4 企業利用と外部連携 | 完了（2027-01-01。[完了報告](phase-4/report.md)） | `test` に統合 |
| 5 総合検証 | 完了（`main` への統合の承認 2027-01-02。[完了報告](phase-5/report.md)） | `test` と `main` に統合 |

## Phase 5 の単位

[実装計画](phase-5/plan.md)の順に進めた。

| 単位 | 状態 | 証拠・残り |
|---|---|---|
| 5-1 Docker での本番構成 | 実装・確認済み | `deploy/docker/test.sh` `test-engine.sh`（CI）。本番のサーバーは未確認 |
| 5-2 証跡の既定の保持期間 | 実装・試験済み | 新しいプロジェクトは14日 |
| 5-3 残りの確定要件 | 一部 | 計画の同時実行数、通知の制限と保持、画面操作による状態の取得（`state-screen.db.test.ts`）を実装。playwright-api の改修が要る3つは未実装（[Q-17](open-issues.md)） |
| 5-4 大量データ・同時利用 | 確認済み | 10万件・30人で、目標をすべて達成 |
| 5-5 障害と復元 | 確認済み | 停止、満杯、復元の失敗。1.5 GB の復元39秒 |
| 5-6 セキュリティ | 確認済み | 独立レビュー2件。重大な指摘は残っていない |
| 5-7 使いやすさと手引き | 実装・確認済み | `accessibility.spec.ts`、[手引き](manual/README.md)。担当者による確認は未実施 |
| 5-8 受入と仕上げ | 完了。実環境での確認は残る | [トレーサビリティ](traceability.md) |

## Phase 4 の単位

[実装計画](phase-4/plan.md) の順に進めた。

| 単位 | 状態 | 証拠・残り |
|---|---|---|
| 4-1 LDAP・OIDC | 実装・試験済み | `identity.db.test.ts` `ldap.test.ts` `enterprise.spec.ts` `verify-ldap.ts`（Samba）。実際の AD・IdP は未確認 |
| 4-2 APIトークン | 実装・試験済み | `mcp.db.test.ts`（トークンでできない操作） `enterprise.spec.ts` |
| 4-3 MCP | 実装・試験済み | `mcp.db.test.ts`（公式のクライアント）。実際の AI 製品は未確認 |
| 4-4 監査の画面 | 実装・試験済み | `governance.db.test.ts` `enterprise.spec.ts` |
| 4-5 保持期間 | 実装・試験済み | `governance.db.test.ts` `run.spec.ts`。日数は未決定（E-06） |
| 4-6 配備 | 実装・確認済み | `deploy/smoke.sh` `deploy/test/run.sh`（CI の kind）。実際の OpenShift・Registry・GitLab は未確認 |
| 4-7 バックアップと復元 | 実装・確認済み | `run.db.test.ts`「バックアップからの復元」、`deploy/smoke.sh`。本番の量での時間は未計測 |
| 4-8 仕上げ | 完了 | 独立レビューの指摘を修正。性能目標を達成 |

## Phase 3 の単位

[実装計画](phase-3/plan.md) の順に進める。

| 単位 | 状態 | 証拠・残り |
|---|---|---|
| 3-1 検証ルールの拡張 | 実装・試験済み | `rules.test.ts` `run.db.test.ts` `steps.spec.ts` |
| 3-2 要求と観点 | 実装・試験済み | `quality.db.test.ts` `quality.spec.ts` |
| 3-3 ケース生成 | 実装・試験済み | `generate.test.ts` `generate.db.test.ts` `generate.spec.ts` |
| 3-4 手動判定と失敗原因 | 実装・試験済み | `run.db.test.ts`（手動判定と失敗の原因） `run.spec.ts` |
| 3-5 網羅性 | 実装・試験済み | `coverage.test.ts` `coverage.db.test.ts` `quality.spec.ts` |
| 3-6 スイートと計画 | 実装・試験済み | `progress.test.ts` `plan.db.test.ts` `scenario.spec.ts` |
| 3-7 Excel・JSON・ZIP | 実装・試験済み | `xlsx.test.ts` `transfer.db.test.ts` `report.db.test.ts` `transfer.spec.ts`。LibreOffice で保存し直しても変化なし。実物の Excel は未確認（V-01） |
| 3-8 仕上げ | 実装・試験済み | `phone.spec.ts`。独立レビューの指摘27件と、再レビューの指摘6件を修正。性能目標を達成。実物との契約試験14項目 |

## Phase 1 の単位

[実装計画](roadmap.md) の順に進める。

| 単位 | 状態 | 証拠・残り |
|---|---|---|
| 1-0 前提の確認 | 一部 | Windows・IME・Excel の実機確認と担当者の操作観察は**未実施**（環境が必要） |
| 1-1 ログインと権限 | 実装・試験済み | `auth.db.test.ts` `admin.db.test.ts` `account.spec.ts` |
| 1-2 環境と操作の目録 | 実装・試験済み | `environment.db.test.ts` `client.test.ts` `environment.spec.ts`。実 playwright-api（937f3fb）との一覧・契約・送信・照会・証跡・DB照会を手動で確認 |
| 1-3 仕様とケース表 | 実装・試験済み | `asset.db.test.ts` `assets.spec.ts` `cases.spec.ts` `layout.spec.ts`。2人の同時編集、応答を失った保存の再送、10,000件をサーバー接続で確認 |
| 1-4 手順と検証 | 実装・試験済み | `evaluate.test.ts`（演算17×期待9×実測10の全組合せを含む）`input.test.ts` `steps.db.test.ts` `steps.spec.ts`。V-03（正規表現エンジン）を確認 |
| 1-5 実行 | 実装・試験済み | `run.db.test.ts` `worker.db.test.ts` `run.spec.ts` `verify-real-engine.ts`（実物の playwright-api 937f3fb と製品のWorker。強制終了・再起動で二重送信なし）。10,000件の開始 1.9秒。未実装: 実行単位の同時実行数、要求IDによる自動照合（既存APIの改修待ち） |
| 1-6 結果と証跡 | 実装・試験済み | `run.db.test.ts`「証跡」、`run.spec.ts`。実物の playwright-api の画像・Trace でも確認。V-04（閉域での Trace 表示）を確認。残り: 保持期間（E-06 の決定待ち、Phase 4）、複数 Pod での PVC 共有（E-01） |
| 1-7 CSV | 実装・試験済み | `csv.test.ts`、`asset.db.test.ts`「CSV」、`cases.spec.ts`。実物の Excel での往復は未確認（V-01） |
| 1-8 仕上げ | 実装・試験済み | 独立レビュー2件の指摘を修正（`security.db.test.ts`、`run.db.test.ts`「レビューで見つかった誤り」）、性能目標を達成（`perf.ts`）、実物との契約試験をCIに追加。[完了報告](phase-1/report.md) |

## Phase 2 の単位

内容は [実装計画](phase-2/plan.md)。

| 単位 | 状態 | 証拠・残り |
|---|---|---|
| 2-1 依存・分岐・並列 | 実装・試験済み | `graph.test.ts` `scenario.db.test.ts` |
| 2-2 共通手順 | 実装・試験済み | 同上、`scenario.spec.ts` |
| 2-3 営業日と環境状態 | 実装・試験済み | `business-day.test.ts` `wait.db.test.ts` `settings.spec.ts`。実際の業務システムの表では未確認（E-05） |
| 2-4 待機と手動確認 | 実装・試験済み | `wait.db.test.ts`。複数日は時計を進めて確認 |
| 2-5 中断・再開と外部通知 | 実装・試験済み | `wait.db.test.ts` `review.db.test.ts` `settings.spec.ts` |
| 2-6 画面 | 実装・試験済み | `scenario.spec.ts` `steps.test.ts`。担当者による操作の観察は未実施 |
| 2-7 版と計画の基本 | 実装・試験済み | `plan.db.test.ts` `scenario.spec.ts` `settings.spec.ts` |
| 2-8 仕上げ | 実装・試験済み | 独立レビュー3件の指摘40件に対応。性能目標を維持。実物との契約試験14項目 |

## 記録

| 日付 | 内容 |
|---|---|
| 2026-12-30 | 基準文書から `test`、`develop/phase-0` を作成。既存APIの調査、技術実証、スキーマ、状態機械、画面試作、CI、設計文書を作成。[完了報告](phase-0/report.md) |
| 2026-12-31 | Phase 0 の承認と、★8件の決定。`test` へ統合。`playwright-api` に改修 Issue 2件を起票。Phase 1 を開始 |
| 2026-12-31 | Phase 1 の実装、独立レビューと修正、性能計測を終え、[完了報告](phase-1/report.md)を作成。`test` への統合は確認後 |
| 2026-12-31 | 利用者の承認を受け、Phase 1 を `test` へ統合。Windows・IME・Excel の実機確認（V-01）と Codex のレビューは未実施のまま残る。Phase 2 は未着手 |
| 2026-12-31 | 利用者の回答: 毎回のログインができない業務は今回の対象外（Q-12）。業務日付・バッチ状態はDBで確認できる（E-05） |
| 2027-01-01 | 利用者の確定要求: 接続してよいDBは本システムのDBだけで、テスト環境のDBへの直接接続は禁止。対象DBとして PostgreSQL にも対応（`playwright-api` に Issue 11 を起票） |
| 2027-01-01 | Q-05（期限を過ぎても待つ）、Q-08（Phase 2 の計画は対象と版の固定まで）を決定。Phase 2 の実装、独立レビューと修正、性能計測を終え、[完了報告](phase-2/report.md)を作成。`test` への統合は確認後 |
| 2027-01-01 | 利用者の承認を受け、Phase 2 を `test` へ統合。応答消失の自動照合（R-01）、実環境での確認、Codex のレビューは残る。Phase 3 は未着手 |
| 2027-01-01 | 利用者の承認を受けて Phase 3 を開始。Excel の方式を比較し（ADR-0008）、[実装計画](phase-3/plan.md)を作成 |
| 2027-01-01 | Phase 3 の実装、独立レビューと修正、再レビューと修正、性能計測を終え、[完了報告](phase-3/report.md)を作成。`test` への統合は確認後 |
| 2027-01-01 | 利用者の承認を受け、Phase 3 を `test` へ統合。実物の Excel での確認（V-01）、再レビュー後の修正の独立確認、Codex のレビューは残る。Phase 4 は未着手 |
| 2027-01-01 | 統合後のCIで、表示設定を変えた直後に読み込み直すと前の配置に戻る不具合を発見（Phase 1 から）。修正して `test` へ統合 |
| 2027-01-01 | 利用者の指示: `test` へのマージは承認不要。`main` へのマージは、引き続き承認を得てから行う |
| 2027-01-01 | 利用者の承認を受けて Phase 4 を開始。実装、独立レビューと修正、性能計測を終え、[完了報告](phase-4/report.md)を作成。`test` へ統合。実環境（AD・IdP・OpenShift・GitLab）での確認と Codex のレビューは残る。Phase 5 は未着手 |
| 2027-01-02 | 利用者の承認を受けて Phase 5 を開始。回答: 実環境は Docker、試せるテスト環境は今はない、証跡を残す日数は二週間程度 |
| 2027-01-02 | Docker の本番構成、大量データと障害の検証、使いやすさの改善、手引き、独立レビューと修正を終え、[完了報告](phase-5/report.md)を作成。`main` への統合は利用者の承認待ち |
| 2027-01-02 | 利用者の決定: 実装していない要求のうち、画面操作による状態の取得だけを先に実装し、playwright-api の改修が要るものは対応しない。`main` へ今の内容で統合する。リポジトリは公開のまま許諾なし（Q-10）、失ってよいデータは最大1日分（E-06）、表の行数は結果欄を開いた状態で数える（Q-11）、機密の列を見られるのは設計者以上（Q-14） |
| 2027-01-02 | `playwright-api` の改修の課題と対応内容を Issue に整理（[9](https://github.com/sumikof/playwright-api/issues/9)〜[13](https://github.com/sumikof/playwright-api/issues/13)。12と13を新しく起票） |
| 2027-01-02 | 画面操作による状態の取得を実装し、独立レビューの指摘を修正。`test` と `main` へ統合 |
