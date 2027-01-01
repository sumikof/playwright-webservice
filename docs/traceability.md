# 要求仕様トレーサビリティ

更新: 2027-01-01（Phase 3）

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
| F01 仕様と操作の組合せ | 結合テストとシナリオ、分岐・並列・合流・共通手順を実装 | [execution](design/execution.md) 9章、[連携](design/playwright-api-integration.md) | `graph.test.ts` `scenario.db.test.ts` `scenario.spec.ts` | 1、2 |
| F02 テストデータ | ケース表・列・共通データ・環境別の値を実装 | [value-rules](design/value-rules.md) 1〜3章、ADR-0006 | `cell-value.test.ts`、`cases.spec.ts` | 1 |
| F03 実行制御 | 結合テストの選択・一括・失敗のみ再実行・取消・結果確認、複数営業日・待機・通知・中断と再開・計画からの実行を実装。応答消失の自動照合は未実装（既存API改修待ち） | [execution](design/execution.md) | `execution-state.test.ts` `run.db.test.ts` `worker.db.test.ts` `wait.db.test.ts` `review.db.test.ts` `run.spec.ts` | 1、2 |
| F04 検証 | 1つの値の比較と組合せを実装。明細・集合・計算・登録済みの検証も実装 | [value-rules](design/value-rules.md) 4〜6章 | `evaluate.test.ts` `steps.db.test.ts` `steps.spec.ts` | 1、3 |
| F05 資産と版 | 実行と計画での固定、履歴、旧版の復元、利用箇所を実装 | [database](design/database.md) 2章 | `plan.db.test.ts` `settings.spec.ts` | 1、2、3 |
| F06 設計・網羅性 | 要求・観点・結び付け・ケース生成を実装。網羅性（要求・設計・実行・成功・検証済み・業務フロー・組合せ）も実装 | [database-tables](design/database-tables.md) | `generate.test.ts` `quality.db.test.ts` `generate.db.test.ts` | 3 |
| F07 環境・日付 | カレンダー、業務日付・バッチの取得（照会・手動・通知）、日付の照合を実装。実際の業務システムでは未確認 | [execution](design/execution.md) 6・10章 | `wait.db.test.ts` `business-day.test.ts` `settings.spec.ts` | 1、2 |
| F08 結果・証跡 | 結果・画像・Trace・試行履歴を実装。手動判定・失敗の原因・障害票を実装 | [screens](design/screens.md) 5章、[security](design/security.md) 4章 | 証跡の理由必須、手動判定の追記を試験 | 1、3 |
| F09 計画・進捗 | 対象の選択・スイート・版の固定・実行・担当・日別の予定と実績・進捗を実装 | [api](design/api.md) 3章 | `progress.test.ts` `plan.db.test.ts` `scenario.spec.ts` | 2、3 |
| F10 入出力 | CSV・Excel・JSONの往復、差分の確認、結果報告書、証跡ZIPを実装 | [api](design/api.md)、[security](design/security.md) 5章 | `import_job` | 1、3 |
| F11 権限・認証 | ローカル・LDAP・OIDC の認証、結び付けと移行、グループによる所属、役割、監査の記録・閲覧・出力、保持期間を実装。実際の AD・IdP は未確認 | [security](design/security.md) | `auth.db.test.ts` `identity.db.test.ts` `governance.db.test.ts` `enterprise.spec.ts`、プロジェクト分離の試験 | 1、4 |
| F12 REST・MCP | REST と OpenAPI、APIトークン、MCP の17ツールを実装。実際の AI 製品からの接続は未確認 | [api](design/api.md)、[mcp](design/mcp.md) | `mcp.db.test.ts`（REST との一致、全ての入口の拒否）、`enterprise.spec.ts` | 1〜4 |

## アーキテクチャ

| ID | 現在 | 証拠 |
|---|---|---|
| A01 専用クライアント | 実装。CIで実物と契約試験 | [連携設計](design/playwright-api-integration.md)、`spikes/durable` |
| A02 React/Hono/TS | 実装 | `apps/`、CI |
| A03 PostgreSQL＋PVC | 実装。複数Podでの共有は未検証（E-01） | マイグレーション、`schema.db.test.ts` |
| A04 キュー＋永続実行 | 実装。待機・中断を含む | ADR-0002、`wait.db.test.ts`、`worker.db.test.ts`、`verify-real-engine.ts` |
| A05 共通サービス | 実装（REST と MCP から利用。MCP は REST の入口を内部で呼ぶ） | [api](design/api.md)、[mcp](design/mcp.md) |
| A06 認証 | 実証 | ADR-0004、`spikes/auth` |
| A07 分離配備・閉域 | 実装（1つのイメージ、Kustomize、閉域への持ち込みと作り直し、復元）。実際の OpenShift は未確認 | [deploy](../deploy)、`deploy/smoke.sh`、`deploy/test/run.sh`、[手順](operations/deployment.md) |
| A08 利用者中心のモデル | 実装（シナリオ、計画を含む） | ADR-0006、[screens](design/screens.md) |
| A09 高密度画面 | 実装（Phase 4 までの画面。スマートフォンは進捗と結果の閲覧だけ） | `e2e/`、性能計測 |
| A10 段階実装 | 進行中 | [進捗](progress.md) |

## 受入シナリオ

| ID | 確認した範囲 | 残り | 受入Phase |
|---|---|---|---|
| AT-01 | サーバー接続で10,000件の表示・検索・スクロール | 利用者の端末、大量の資産 | 1、5 |
| AT-02 | 貼り付け、エラー表示、元に戻す、保存、競合 | 実際の Excel と IME（V-01） | 1 |
| AT-03 | 期待した業務エラーは PASS、取得できない値は ERROR、DB照会の検証（`run.db.test.ts` `evaluate.test.ts`）。応答は模擬の接続先 | 実際の業務システム | 1 |
| AT-04 | 計画の開始後に手順・ケース・共通データ・共通手順を変えても、固定した版で動くこと、やり直しで件数と実績が増えないこと（`plan.db.test.ts`） | — | 2、3 |
| AT-05 | 製品コードで、時計を進めて3つの別の日に実行。週末と臨時休業をはさみ、前日のバッチを待ち、番号を引き継ぐ（`wait.db.test.ts`）。実物の playwright-api でも翌営業日まで確認 | 実際に日をまたぐ実行、実際の業務システム | 2 |
| AT-06 | 製品コードで、待機中に Worker とジョブを失っても、理由・条件・変数を保って続けること。実物の playwright-api でも確認 | OpenShift での Pod の再起動 | 2、4 |
| AT-07 | 製品コードと画面で、再送せず確認を求め、値を補って続けること | 自動照合（既存API改修）、複数日のシナリオ | 1、2 |
| AT-08 | 手動判定の追記、集計、取り消し（`run.db.test.ts` `run.spec.ts`） | – | 3 |
| AT-09 | 除外の理由と分母、再試行で増えないこと（`coverage.test.ts` `coverage.db.test.ts` `generate.db.test.ts`） | – | 3 |
| AT-10 | 出力してそのまま取り込むと変化なし、別プロジェクトへの移行で参照が保たれる、差分、競合で何も変えない、機密を出さない（`transfer.db.test.ts` `report.db.test.ts` `transfer.spec.ts`）。LibreOffice での開き直し | 実物の Excel（V-01） | 3 |
| AT-11 | 製品で、LDAP から OIDC へ移しても同じ内部UUIDと所属・履歴を保つこと | 実AD・実IdP | 4 |
| AT-12 | 製品で、MCP の権限が REST と一致し、他プロジェクトを拒むこと | 実際の AI 製品からの接続 | 4 |
| AT-13 | 外部通信のないネットワークでの起動、配備の定義の適用、別のDBへの復元、外部通信なしでのイメージの作り直し | 実際の OpenShift | 4 |
