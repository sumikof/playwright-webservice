# 要求仕様トレーサビリティ

更新: 2027-01-02（Phase 5）

| 記号 | 意味 |
|---|---|
| ◎ | 実装し、試験で確かめた |
| ○ | 実装し、試験で確かめた。実際の環境や製品での確認が残る |
| △ | 一部を実装していない。右の欄に示す |

正式版としての受入は、利用者の確認で決まる。この表は、その判断の材料である。

## 機能要件

| ID | 状態 | 残り・実装していないもの | 設計 | 主な試験 |
|---|---|---|---|---|
| F01 仕様と操作の組合せ | ◎ | – | [execution](design/execution.md) 9章、[連携](design/playwright-api-integration.md) | `graph.test.ts` `scenario.db.test.ts` `scenario.spec.ts` |
| F02 テストデータ | ○ | 実際の Excel と IME（V-01） | [value-rules](design/value-rules.md) 1〜3章、ADR-0006 | `cell-value.test.ts` `cases.spec.ts` |
| F03 実行制御 | △ | 応答が消えた操作の**自動照合**。人による確定だけが動く（R-01） | [execution](design/execution.md) | `run.db.test.ts` `worker.db.test.ts` `wait.db.test.ts` `review.db.test.ts` `upkeep.db.test.ts` `run.spec.ts` |
| F04 検証 | ◎ | 業務固有の検証関数は、組み込みの2種。増やすときは、製品のコードに加える | [value-rules](design/value-rules.md) 4〜6章 | `evaluate.test.ts` `rules.test.ts` `steps.db.test.ts` `steps.spec.ts` |
| F05 資産と版 | ◎ | – | [database](design/database.md) 2章 | `plan.db.test.ts` `settings.spec.ts` |
| F06 設計・網羅性 | ◎ | 画面項目と業務ルールは、要求・観点の題名で区別する（専用の種類はない） | [database-tables](design/database-tables.md) | `generate.test.ts` `quality.db.test.ts` `coverage.db.test.ts` |
| F07 環境・日付 | △ | 状態の取得元のうち、**画面の操作**から取る方法。DB照会・手動・通知（API）は動く。実行の予定は日付までで、時刻は持たない。実際の業務システム（E-05） | [execution](design/execution.md) 6・10章 | `wait.db.test.ts` `business-day.test.ts` `settings.spec.ts` |
| F08 結果・証跡 | △ | **実行ログの保存**と、画像・Trace を取る条件の**画面からの指定**。playwright-api が返さず、受け付けないため（失敗時の画像と Trace は必ず取る） | [screens](design/screens.md) 5章、[security](design/security.md) 4章 | `run.db.test.ts` `governance.db.test.ts` `run.spec.ts` |
| F09 計画・進捗 | ◎ | – | [api](design/api.md) 3章 | `progress.test.ts` `plan.db.test.ts` `scenario.spec.ts` |
| F10 入出力 | ○ | 実際の Excel（V-01。LibreOffice で確認） | [api](design/api.md)、[security](design/security.md) 5章 | `xlsx.test.ts` `transfer.db.test.ts` `report.db.test.ts` `transfer.spec.ts` |
| F11 権限・認証 | ○ | 実際の AD・IdP（E-03・E-04） | [security](design/security.md) | `auth.db.test.ts` `identity.db.test.ts` `governance.db.test.ts` `security.db.test.ts` `enterprise.spec.ts` |
| F12 REST・MCP | ○ | 実際の AI 製品からの接続。種類をまたぐ検索は REST と MCP だけで、画面にはない | [api](design/api.md)、[mcp](design/mcp.md) | `mcp.db.test.ts` `enterprise.spec.ts` |

△の扱いは、利用者の判断が要る（[Q-17](open-issues.md)）。

## アーキテクチャ

| ID | 現在 | 証拠 |
|---|---|---|
| A01 専用クライアント | 実装。CIで実物と契約試験 | [連携設計](design/playwright-api-integration.md)、`spikes/durable` |
| A02 React/Hono/TS | 実装 | `apps/`、CI |
| A03 PostgreSQL＋PVC | 実装。複数Podでの共有は未検証（E-01） | マイグレーション、`schema.db.test.ts` |
| A04 キュー＋永続実行 | 実装。待機・中断を含む | ADR-0002、`wait.db.test.ts`、`worker.db.test.ts`、`verify-real-engine.ts` |
| A05 共通サービス | 実装（REST と MCP から利用。MCP は REST の入口を内部で呼ぶ） | [api](design/api.md)、[mcp](design/mcp.md) |
| A06 認証 | 実装。実際の AD・IdP は未確認 | ADR-0004、`identity.db.test.ts` `ldap.test.ts` `verify-ldap.ts` |
| A07 分離配備・閉域 | 実装（1つのイメージ、Kustomize、閉域への持ち込みと作り直し、復元）。Docker だけで動かす構成も加えた。実際の OpenShift は未確認 | [deploy](../deploy)、`deploy/docker/test.sh`、`deploy/smoke.sh`、`deploy/test/run.sh`、[手順](operations/deployment.md) |
| A08 利用者中心のモデル | 実装（シナリオ、計画を含む） | ADR-0006、[screens](design/screens.md) |
| A09 高密度画面 | 実装（スマートフォンは進捗と結果の閲覧だけ） | `e2e/`（`accessibility.spec.ts` を含む）、性能計測 |
| A10 段階実装 | Phase 5 まで実装。受入は利用者の確認待ち | [進捗](progress.md) |

## 受入シナリオ

| ID | 確認した範囲 | 残り | 受入Phase |
|---|---|---|---|
| AT-01 | Docker の本番構成で、全体10万件・1仕様1万件の表示・検索・スクロールと、30人同時 | 利用者の端末 | 1、5 |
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
| AT-13 | 外部通信のないネットワークでの起動、配備の定義の適用、別のDBへの復元、外部通信なしでのイメージの作り直し | 実際の OpenShift、本番のサーバー | 4、5 |
