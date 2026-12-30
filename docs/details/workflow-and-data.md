# 永続実行・データモデル詳細

2026-12-30 / [設計書一覧](../../README.md)

**位置付け**：既存ベースラインの詳細展開。F/A番号は確定した採用方式に対応する。具体的な列・画面・動作例・状態遷移・受入シナリオは設計の具体化案であり、新規に承認された仕様ではない。過去の提案原文の全内容は復元できていないため、推測を確定事項扱いしない。

## A08：利用者中心のモデル

利用者はケースと入力・期待値を一体で編集する。データセット、検証、版を毎回別画面で作成させない。結合と業務シナリオで操作体験を分け、共通実行モデルを用いる。Scenarioは既存APIの操作、TestSpecificationは共通手順、TestCaseは個別パターン、Executionは実行単位である。

| 概念 | 属性・関連の具体化案 |
|---|---|
| Project/System/Environment | プロジェクト、対象システム、環境グループ内の接続先 |
| Scenario/QueryDefinition | 操作ID、入出力スキーマ、契約版 |
| TestSpecification/TestStep/Dependency | 種別、工程、依存、入力/出力 |
| TestCase/Dataset/SharedData | ケース行、可変値、共通データ、環境別値 |
| Requirement/TestCondition/CoverageLink | 仕様・観点・ケースの関係 |
| Assertion/AssetVersion | 検証定義、改訂 |
| TestSuite/TestPlan/PlanItem | 資産群、計画対象、固定版 |
| Execution/ExecutionAttempt/StepExecution | 実行対象、試行、工程結果、外部run ID |
| RunVariable/WaitCondition | 値、スコープ、元工程、待機条件、評価日時 |
| AssertionResult/Artifact/ManualReview | 判定、保存先、証跡、手動確認 |
| User/UserIdentity/ProjectMember/ApiToken | 内部ID、外部認証ID、権限、トークン |
| AuditLog/Secret/OutboxEvent | 監査、秘密参照、実行整合 |

DatasetRowとTestCaseの正式境界は未確定。ケースを巨大JSON一件にまとめず行単位で扱う。検索対象は正規化列と索引、可変入出力・式・スナップショットはJSONB。秘密値は参照で扱う。

```mermaid
erDiagram
  PROJECT ||--o{ TEST_SPECIFICATION : owns
  TEST_SPECIFICATION ||--o{ TEST_STEP : defines
  TEST_SPECIFICATION ||--o{ TEST_CASE : contains
  TEST_CONDITION ||--o{ COVERAGE_LINK : links
  TEST_CASE ||--o{ COVERAGE_LINK : covers
  TEST_PLAN ||--o{ PLAN_ITEM : includes
  PLAN_ITEM ||--o{ EXECUTION : executes
  EXECUTION ||--o{ EXECUTION_ATTEMPT : attempts
  EXECUTION_ATTEMPT ||--o{ STEP_EXECUTION : records
  EXECUTION_ATTEMPT ||--o{ RUN_VARIABLE : stores
  STEP_EXECUTION ||--o{ ASSERTION_RESULT : verifies
  STEP_EXECUTION ||--o{ ARTIFACT : produces
  STEP_EXECUTION ||--o{ WAIT_CONDITION : awaits
```

概念図であり正式ERDではない。各資産の版固定・スイート・共通データ参照等は正式ERDで補う。

## A04：実行状態の具体化

処理状態と判定を別にする。完了した処理の結果FAILはあり得る。期待通りの業務エラーならPASS。状態名・遷移の正式仕様は要確認。

```mermaid
stateDiagram-v2
  [*] --> READY
  READY --> RUNNING
  RUNNING --> WAITING
  WAITING --> READY: 条件成立
  RUNNING --> RECONCILE: 外部結果不明
  RECONCILE --> READY: 照合後続行可能
  RECONCILE --> ERROR: 続行不能
  RUNNING --> COMPLETED
  RUNNING --> ERROR
  RUNNING --> PAUSED: 中断確定
  WAITING --> PAUSED
  PAUSED --> READY: 再開
  READY --> CANCELLED
  WAITING --> CANCELLED
  PAUSED --> CANCELLED
```

| 状況 | 制御の具体化例 |
|---|---|
| 前工程未完了 | 後工程を起動しない |
| 分岐選択外 | SKIPと理由を保存、合流で誤って待たない |
| 営業日・バッチ待機 | 次回評価、条件、根拠を保存しWorker解放 |
| 読取失敗 | 安全性を確認して再試行 |
| 更新成否不明 | 再送せず業務キー・要求IDで照合 |
| 中断 | 後続起動を止め実行中外部処理の状態確認 |
| 再開 | 保存済み版、変数、完了工程から継続 |
| 取消 | 再開と区別、外部副作用は自動ロールバックしない |

外部連携処理例：DBに要求ID・試行と対象版を保存→既存API要求→run ID記録→非同期照会→結果と変数・証跡を保全→後続ジョブを整合性ある形で登録。応答消失からの回復には既存APIのクライアント要求ID照会・重複抑止の拡張が必要。冪等キーだけで業務側までexactly-onceを保証しない。

DBが正本。ジョブ取得の排他・リース・期限回収、トランザクションまたはOutbox、Worker停止と再起動、スケジューラ重複起動、並列変数書込競合を考慮する。環境利用ロックの除外と内部ジョブ排他は別。

## 変数・版・日付

スコープ：shared、env、input、expected、steps、run、local。例：受注操作出力orderIdをrun変数に保存し、翌営業日の出荷工程で項目選択から参照する。正式な式構文ではない。

日付5種：実行予定/実績、環境業務日付、期待業務日付、個別業務データの日付。条件の評価日時・根拠・取得元を記録する。前日から継続する変数・証跡は実行中に削除しない。

固定対象は仕様、手順、子手順、ケース、データ、共通データ、検証ルールの版。既存API実装版記録と過去環境の復元可能性は別。変更後の新規計画と過去実行を混在させない。

## A01–A07：構成・認証詳細

- React/Vite/Hono/Node.js/TypeScript、モジュラーモノリス＋Worker。REST/MCP/Workerが共通Application Serviceと認可を利用。
- 既存API専用クライアントに接続処理を集約。既存APIの非同期run照会・成果物・名前付きクエリを利用。任意SQLや汎用エンジン抽象化は不要。
- PostgreSQLが状態・資産・キューを管理。証跡のファイル実装はPVC、将来の保存方式切替に備える。RWX要否は実環境で確認、RWOで別ノードから共有を仮定しない。
- LDAP objectGUID、OIDC issuer+subを内部UUIDに関連付ける。LDAPからOIDCへの移行後も権限と履歴を維持。メール一致だけで統合しない。TLS/社内CA、セッション、CSRF、トークン期限/失効/範囲を考慮。
- 同一OCIイメージをWeb/API/MCPとWorkerに分離配備。OpenShift任意UID、非root、SCC、NetworkPolicy、社内Registry、依存固定、CDN/外部テレメトリ排除。閉域で追加ミドルウェアを初期必須にしない。
- 機密参照、暗号鍵の別保全、証跡/Traceの情報漏洩、プロジェクト認可、監査、SSRF対策、バックアップ/復元を設計する。

正式ERD、DDL、状態遷移表、REST/OpenAPIおよびMCPスキーマ、比較/変数構文、ライブラリ、リース/再試行/期限、性能・保持期間はPhase 0で決める。
