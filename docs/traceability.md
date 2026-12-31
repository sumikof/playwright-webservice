# 要求仕様トレーサビリティ

更新: 2026-12-31（Phase 1）

| 記号 | 意味 |
|---|---|
| 設計 | 設計書まで。動くものはない |
| 実証 | 実証コードで方式を確認。製品コードではない |
| 試作 | 模擬データの画面で操作を確認。サーバーに接続していない |
| 基盤 | 製品で使う部品を実装・試験済み。機能としては未完成 |
| 完了 | 機能を実装し受け入れ済み。**現在は0件** |

## 機能要件

| ID | 現在 | 設計 | 部品・証拠 | 実装Phase |
|---|---|---|---|---|
| F01 仕様と操作の組合せ | 結合テストの仕様・順に並ぶ手順を実装。分岐・並列・共通手順は Phase 2 | [execution](design/execution.md) 9章、[連携](design/playwright-api-integration.md) | `test_step` `step_dependency` `operation` | 1、2 |
| F02 テストデータ | ケース表・列・共通データ・環境別の値を実装 | [value-rules](design/value-rules.md) 1〜3章、ADR-0006 | `cell-value.test.ts`、`cases.spec.ts` | 1 |
| F03 実行制御 | 結合テストの選択・一括・失敗のみ再実行・取消・結果確認を実装。計画・中断・複数日は未着手 | [execution](design/execution.md) | `execution-state.test.ts` `run.db.test.ts` `worker.db.test.ts` `run.spec.ts` | 1、2 |
| F04 検証 | 1つの値の比較と組合せを実装。明細・計算式・登録済み検証は Phase 3 | [value-rules](design/value-rules.md) 4〜6章 | `evaluate.test.ts` `steps.db.test.ts` `steps.spec.ts` | 1、3 |
| F05 資産と版 | 設計・基盤（DB） | [database](design/database.md) 2章 | 確定版の変更拒否を試験。旧版の復元・利用箇所は [api](design/api.md) に設計 | 1、2、3 |
| F06 設計・網羅性 | 設計・基盤（DB） | [database-tables](design/database-tables.md) | `case_generation` `coverage_link` | 3 |
| F07 環境・日付 | 試作・設計・基盤（DB） | [execution](design/execution.md) 6・10章 | `environment_observation` | 1、2 |
| F08 結果・証跡 | 結果・画像・Trace・試行履歴を実装。手動判定と原因は Phase 3 | [screens](design/screens.md) 5章、[security](design/security.md) 4章 | 証跡の理由必須、手動判定の追記を試験 | 1、3 |
| F09 計画・進捗 | 設計・基盤（DB） | [api](design/api.md) 3章 | `test_plan` `plan_item` | 2、3 |
| F10 入出力 | ケースのCSVを実装。Excel・JSON・ZIPは Phase 3 | [api](design/api.md)、[security](design/security.md) 5章 | `import_job` | 1、3 |
| F11 権限・認証 | ローカル認証・役割・監査の記録を実装。LDAP・OIDC・監査の画面は Phase 4 | [security](design/security.md) | `spikes/auth`、プロジェクト分離の試験 | 1、4 |
| F12 REST・MCP | 結合テストのRESTとOpenAPIを実装。MCPは Phase 4 | [api](design/api.md)、[mcp](design/mcp.md) | `spikes/mcp`、共通エラー形式 | 1〜4 |

## アーキテクチャ

| ID | 現在 | 証拠 |
|---|---|---|
| A01 専用クライアント | 実装。CIで実物と契約試験 | [連携設計](design/playwright-api-integration.md)、`spikes/durable` |
| A02 React/Hono/TS | 実装 | `apps/`、CI |
| A03 PostgreSQL＋PVC | 実装。複数Podでの共有は未検証（E-01） | マイグレーション、`schema.db.test.ts` |
| A04 キュー＋永続実行 | 実装（結合テスト）。待機は Phase 2 | ADR-0002、`worker.db.test.ts`、`verify-real-engine.ts` |
| A05 共通サービス | 実装（REST から利用）。MCP は Phase 4 | [api](design/api.md)、[mcp](design/mcp.md) |
| A06 認証 | 実証 | ADR-0004、`spikes/auth` |
| A07 分離配備・閉域 | 基盤（起動の分離）／配備は未着手 | `web.ts` `worker.ts`、外部通信なしの E2E |
| A08 利用者中心のモデル | 設計・試作 | ADR-0006、[screens](design/screens.md) |
| A09 高密度画面 | 試作 | E2E 24件、`spikes/grid` |
| A10 段階実装 | 進行中 | [進捗](progress.md) |

## 受入シナリオ

| ID | 確認した範囲 | 残り | 受入Phase |
|---|---|---|---|
| AT-01 | サーバー接続で10,000件の表示・検索・スクロール | 利用者の端末、大量の資産 | 1、5 |
| AT-02 | 貼り付け、エラー表示、元に戻す、保存、競合 | 実際の Excel と IME（V-01） | 1 |
| AT-03 | 期待した業務エラーは PASS、取得できない値は ERROR、DB照会の検証（`run.db.test.ts` `evaluate.test.ts`）。応答は模擬の接続先 | 実際の業務システム | 1 |
| AT-04 | 確定版を変更できないこと（DB） | 計画との連動 | 2、3 |
| AT-05 | 画面の表現（模擬） | すべて | 2 |
| AT-06 | 実証コードで、停止中の通知と変数の保持 | 製品コード | 2 |
| AT-07 | 製品コードと画面で、再送せず確認を求め、値を補って続けること | 自動照合（既存API改修）、複数日のシナリオ | 1、2 |
| AT-08 | 手動判定の追記（DB） | 画面と集計 | 3 |
| AT-09 | – | すべて | 3 |
| AT-10 | – | すべて | 3 |
| AT-11 | 実証コードで、内部UUIDの維持。DB制約 | 製品コード、実AD・実IdP | 4 |
| AT-12 | 実証コードで、MCP の他プロジェクト拒否 | REST との一致 | 4 |
| AT-13 | 画面が外部へ通信しないこと | 配備、復元 | 4 |
