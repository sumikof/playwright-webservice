# システムアーキテクチャ設計書

- プロジェクト: playwright-webservice（表示名は未確定）
- 版: 1.0（設計ベースライン）
- 作成日: 2026-12-30
- 状態: 方式検討完了。詳細設計・実装は未着手。
- [ドキュメント一覧](../README.md)

## 1. アーキテクチャ決定

| ID | 採用方式 |
|---|---|
| A01 | B: 新規独立リポジトリ・既存Playwright API専用クライアント（汎用実行エンジン抽象化なし） |
| A02 | A: React/Vite/Hono/Node.js/TypeScript。モジュラーモノリス＋Worker |
| A03 | B: PostgreSQL＋PVC、証跡保存インターフェース |
| A04 | B: PostgreSQLベースジョブキュー＋独自永続ワークフロー |
| A05 | B: REST/MCP/Workerの共通Application Service |
| A06 | 拡張B: LDAP＋OIDC＋ローカル認証＋APIトークン |
| A07 | B: Web/API/MCPとWorkerのDeployment分離、同一イメージ |
| A08 | C修正: UX優先の共通実行モデル＋テスト種別に最適化した管理モデル |
| A09 | C修正: 高密度業務用ワークスペース |
| A10 | C: 全機能を正式版対象（段階実装、途中成果は検証用） |

### 1.1 構成図（論理）
```mermaid
flowchart TD
  User[利用者] --> Web[React SPA / Hono REST]
  CI[CI・外部ツール] --> Web
  Agent[外部AIエージェント] --> MCP[MCP]
  Web --> Svc[共通認可・Application Service]
  MCP --> Svc
  Svc --> DB[(PostgreSQL・状態/資産/キュー)]
  DB <--> Worker[Scheduler / Worker]
  Worker --> Client[PlaywrightApiClient]
  Client --> PW[対象システム別 Playwright API]
  PW --> Biz[業務システム・DB]
  Worker --> PVC[(証跡PVC)]
  Svc --> PVC
  AD[AD / LDAP] --> Web
  OIDC[OIDC認証基盤] --> Web
```
Web/API/MCPとWorkerは同一イメージから別起動コマンドで起動する。SchedulerはWorker側の管理機能。認証、認可、入力検証、業務サービス、ドメイン、データアクセスを分離するが、サービスの過度な分割はしない。

### 1.2 技術候補と固定事項
- React、Vite、TypeScript、Hono、Node.js、Zod/OpenAPI、PostgreSQL、Drizzle ORM候補、MCP TypeScript SDK。
- UI候補: Tailwind、shadcn/ui、React Router、TanStack Query、React Hook Form、React Flow（必要な複雑フロー表示）、ECharts、ExcelJS。
- データグリッドはAG Grid/Glide Data Gridを優先候補、Handsontable/TanStack Table+Virtualも比較。コピー＆ペースト、キーボード、仮想化、ライセンスを実証して選定する。
- PostgreSQLベースのジョブキューはpg-boss/Graphile Worker等からトランザクション・障害復旧・ライセンス・閉域導入面で選ぶ。
- 認証ライブラリはBetter Auth等を候補とし、LDAP/OIDC/localの統合、セッション、移行の実現性を確認。機能未検証のライブラリを確定済みと扱わない。
- Vitest、Playwrightによる自身の自動テスト。ライブラリのバージョンとライセンス確認・固定はPhase 0で実施。
- 不要な外部基盤（Redis、RabbitMQ、Temporal、S3、Vault、認証ブローカー等）は必須としない。

### 1.3 既存Playwright API連携契約
既存 main の確認時点の構成はHono/TypeScript/Playwright、Oracle/SQLite名前付きクエリ。各システムがforkしてシナリオを実装する運用を維持する。既存APIへのアクセスはPlaywrightApiClientに集約し、汎用Provider化はしない。

**DB接続の範囲（利用者の確定要求 2027-01-01）**: 本システムが接続してよいDBは、本システム自身のDBだけ。テスト環境・テスト対象システムのDBへの直接接続は禁止し、検証・待機条件・業務日付・バッチ状態を含むすべての照会を Playwright API の名前付きクエリ経由で行う。対象システムのDBは Oracle に加えて PostgreSQL にも対応する（Playwright API 側の改修。[Issue 11](https://github.com/sumikof/playwright-api/issues/11)）。

| API | 用途 |
|---|---|
| GET /scenarios | シナリオ一覧 |
| GET /queries | 名前付きクエリ一覧 |
| GET /doc | OpenAPI・スキーマ |
| POST /scenarios/{id}/runs | 非同期実行要求 |
| GET /scenarios/{id}/runs/{runId} | 状態・結果取得 |
| GET /runs/{runId}/artifacts/{name} | 成果物取得 |
| POST /queries/{id} | 同期DB検索 |
| GET /health | ヘルス確認 |

必要な既存側拡張は個別Issue/PRで実施: クライアント実行要求IDと永続的照会・重複実行抑止、機密項目の保存制御、サービス間認証または認証プロキシ、実行中断の契約（実際の中断可能性を区別）、コード/API版、成果物取得と保持の契約、必要時のみセッション継続。既存runsの平文params・一時ファイル・単一Pod前提・起動時保持掃除を踏まえて設計する。実機Oracleの検証は既存PR記録上未実施。無改修で全要件を満たすと仮定しない。

### 1.4 永続ワークフロー
DBを実行状態の正本、キューは配送と並行処理。実行状態とジョブ登録の整合性は同一トランザクション利用またはTransactional Outbox。DAGの依存・条件・合流、子手順参照の循環検査、変数の明示的出力→入力マッピング、書き込み競合の検証、ステップ別試行履歴を扱う。
- ワークフローとステップごとに READY/RUNNING/WAITING/PAUSED/COMPLETED/FAILED/ERROR/CANCELLED 等の状態を分離し、結果不明の照合待ち状態を設ける。条件分岐で未選択の経路は明示的にSKIPとし合流判定を正しく行う。
- DBに条件・次回評価日時・確定した結果・変数・実行対象版を保存。外部API状態照会も長時間Workerを占有しないよう設計する。
- ジョブ取得時の排他/リース、期限切れ回収、Workerのgraceful shutdown、重複配信・競合・再起動対策。環境利用管理の除外とジョブ内部整合性は別。
- 副作用の有無を操作単位で分類し、読み取り/検証の安全な再試行と書き込み操作を区別する。外部APIが受付済みでも業務側のコミット結果が不明なケースがある。冪等キーだけでexactly-onceを保証せず、照合または手動判断を要求する。
- 中断は後続起動停止、実行中の外部処理は中断可否と結果を照合。再開と再テストは異なる。複数日テストの終了条件までデータ保全。

### 1.5 API・MCP
REST /api/v1/projects/{pid}/... にテスト資産、仕様・観点、環境、計画、実行、結果、網羅性、インポート/エクスポートを提供。ページネーション、範囲取得、フィルター、ソート、一括更新・dry-run、競合バージョン、冪等性キー、エラー形式、リクエストID、監査。
MCP /mcp から共通Application Serviceを呼ぶ。ツールの入力・出力契約を明示し、管理者専用操作を無条件に公開しない。Webの進捗更新はSSEを基本候補、切断時にRESTで再取得。MCPのクライアント別認証互換性、セッション/接続の複数Pod時整合は検証事項。

### 1.6 セキュリティ
- サーバー側でプロジェクト認可、権限範囲、参照整合性、証跡アクセスを確認。Workerは実行コンテキストを検証。
- ローカルパスワードはArgon2id等でハッシュ化。セッションはサーバー管理、Cookie HttpOnly/Secure/SameSite、CSRF対策。LDAP/OIDC通信、TLS/社内CA、OIDCの正しい検証。
- テスト認証情報はSecret参照、DB暗号化保存＋別管理暗号鍵、Kubernetes Secretを併用。復号は必要な実行時のみ。機密項目はログ・API戻り値・DB結果・インポート/出力・証跡から必要に応じ除外。Traceやスクリーンショットには機密が残りうるので安全な取得条件・閲覧制御も必要。
- 接続先変更は管理権限。許可接続先、URL/リダイレクト検証、NetworkPolicy等でSSRF・無権限通信を防止。Playwright API直接外部公開は原則行わない。
- 一括操作、更新、手動判定、認証、実行、トークン、接続先、シークレット利用の監査。監査履歴に秘密値を入れない。
- アップロード/ダウンロード、ファイルパス、制限、外部データ混入、不要サービス権限を検証。閉域でも認証・認可を省略しない。

## 2. データモデル（概念）

利用者が扱う主語は「シナリオ」「テスト仕様」「テストケース」「共通データ」「テスト計画」「テスト結果」。テスト仕様＝共通手順＋複数の個別ケース（各ケースは入力と期待値の一パターン）。既存APIのscenarioは操作単位、業務シナリオテストはユーザーの業務フローとして区別する。データセット・検証ルール・版は内部や必要時の詳細編集に隠し、通常操作を分断しない。

| 概念 | 役割 |
|---|---|
| Project / System / Environment | 所属・テスト対象・接続先グループ |
| User / UserIdentity / ProjectMember / ApiToken | 内部ユーザー・認証ID・権限・外部アクセス |
| Scenario / QueryDefinition | 既存APIの操作/検索カタログと契約版 |
| Requirement / TestCondition / CoverageLink | 仕様・観点・個別ケースの対応 |
| TestSpecification / TestStep / Dependency | テスト仕様・順序・依存・工程 |
| TestCase / Dataset / DatasetRow / SharedData | ケース（個別データパターン）・再利用データ集合・共通データ |
| Assertion / AssetVersion | 検証定義と資産改訂 |
| TestSuite / TestPlan / PlanItem | 資産群・計画・計画対象と版 |
| Execution / ExecutionAttempt / StepExecution | 計画上の実行単位・試行・ステップ結果 |
| RunVariable / WaitCondition | 引き継ぎ値・待機条件 |
| AssertionResult / Artifact / ManualReview | 判定・証跡・手動判定履歴 |
| AuditLog / Secret / OutboxEvent | 操作ログ・秘密参照・ジョブ整合性 |

DatasetRow と TestCase を無条件に重複保存しない。個別パターンとケース識別の境界、再利用時の参照/コピー、版固定契約を詳細ER設計で確定する。データパターンは行単位でアクセス可能にし、一つの巨大なJSONに格納しない。検索・集計・参照整合性は正規化した列、可変入力/出力・式・スキーマ・実行スナップショットにJSONB。秘密値は参照として保護。
変数スコープ: shared、env、input、expected、steps、run、local。UIで参照元/項目を選択させる。式は安全な宣言型。前日の採番値をrun変数として保存し翌日のstep入力に渡す。
例: 1件の受注登録テスト仕様に数量0/1/999/1000の4ケースを登録し独立実行。業務シナリオテストでは第1日受注、第2日出荷、第3日売上検証と正常系手順を再利用し、1業務パターンにつき1実行として管理する。

## 3. インフラ・運用
- OpenShift: Web/API/MCP DeploymentとWorker Deploymentを分離、単一OCIイメージでstart:web/start:worker/db:migrateを切替。React静的成果物はHono配信。外部RouteはWeb、内部Service、ConfigMap、Secret、NetworkPolicy、ServiceAccount、Migration Job。DBは既存PostgreSQLも利用可。
- PVCは証跡用、RWXが双方の別Podからの直接マウントの前提。RWOのみの場合は同一Pod構成（開発・小規模）または証跡アクセス集約を検討。StorageClass実態を確認し、RWOで異なるノードから共有できる前提にしない。ArtifactStorageはファイル実装のみを初期採用し将来S3切替余地を確保。
- restricted-v2 SCC、任意UID、非root、特権なし、capabilities削除、必要箇所のみ書込、社内CA、適切なreadiness/liveness/graceful shutdown。複数Worker時のスケジューラ重複実行防止。自動スケーリングは必須にしない。
- Kustomize base/overlays、ローカルDocker Compose。オフラインはビルド済みOCIイメージ、または依存資材持ち込みによる再ビルド。依存固定、CDN・外部フォント・外部テレメトリ排除、社内Registry/GitLab CI/CD、SBOM・脆弱性検査。Node/npm版・固定イメージは検証選定。
- PostgreSQLと証跡の整合性あるバックアップ、暗号鍵/Secretの別保全、復元時の外部実行照合、保持期間。独自バックアップ管理UIは作らず社内基盤を利用。RPO/RTO・容量・保持年数は未確定。

## 4. 詳細設計・実証事項（未確定）
- 新規リポジトリ名・公開範囲・正式名称、既存API側改修の実装契約と優先順。
- グリッド・ジョブキュー・認証ライブラリの選定、バージョン/ライセンス、正式ER/REST/MCPスキーマ。
- AD設定・社内CA・移行マッピング/OIDC IdP/クライアント登録・MCP認証互換性、機密データの定義、保存制御。
- 業務日付/バッチ状態取得の契約・待機条件の期限/再試行・通知認証・重複通知対応。
- セッション継続が必要な実業務フロー、外部実行を照合するための業務キー、停止・再開の境界。
- RWX利用可否、既存PostgreSQL利用、証跡容量/保持期間、RPO/RTO、性能・同時実行上限、対応ブラウザ。
- 実データでのUX実証、実Oracle・LDAP・OIDC・OpenShift環境の動作受入。

## 5. 参考資料
- 既存リポジトリ README: https://github.com/sumikof/playwright-api/blob/main/README.md
- DB API実装PR: https://github.com/sumikof/playwright-api/pull/8
- 本会話での確定事項（F01–F12、A01–A10）。
