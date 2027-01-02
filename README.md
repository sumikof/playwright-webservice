# playwright-webservice

企業向けの結合テスト・業務シナリオテスト・回帰テストを統合管理するWebアプリケーション。既存の [playwright-api](https://github.com/sumikof/playwright-api) を操作・DB検索の実行エンジンとして利用する独立プロジェクトです。

## 設計の基本方針

- テスト担当者の使いやすさ・分かりやすさを最優先する。
- 結合テストでは、高密度のExcelに近いテストデータ編集と網羅的な検証を実現する。
- 業務シナリオテストでは、実日付も異なる複数営業日にまたがる業務工程・バッチ待機・データ引き継ぎ・中断再開に対応する。
- React / Vite / Hono / TypeScript、PostgreSQL、PVC、永続ジョブキュー、REST API / MCP、LDAP / OIDC、OpenShift・完全閉域環境を基本とする。
- 全確定機能を正式版の開発対象とし、Phase 0〜5で段階実装・検証する。中間成果をMVPとして打ち切らない。

## ドキュメント

| 文書 | 内容 |
|---|---|
| [機能要求仕様書](docs/requirements.md) | 調整済みの機能要件 F01–F12、対象外機能 |
| [システムアーキテクチャ設計書](docs/architecture.md) | A01–A10、技術構成、API・実行制御、データモデル、インフラ、未確定事項 |
| [画面構成・UX設計書](docs/ux-design.md) | 高密度業務用ワークスペース、操作性・受入目標 |
| [開発フェーズ計画書](docs/development-plan.md) | Phase 0〜5、ブランチ戦略、実装・レビュー・受入条件 |

### 詳細展開（確定事項と具体化案を区別）

| 文書 | 内容 |
|---|---|
| [機能別詳細要求・業務動作](docs/details/functional-specification.md) | F01–F12、テストケース例、複数営業日シナリオ |
| [永続実行・データモデル詳細](docs/details/workflow-and-data.md) | 概念ER、状態遷移、外部実行照合、変数・版 |
| [画面別UX・操作仕様](docs/details/screen-specification.md) | ワークスペース構成、画面別操作、グリッド |
| [採用決定一覧・フェーズ別受入条件](docs/details/acceptance-and-decisions.md) | 22項目への追跡、実装フェーズ、横断受入例 |

既存4文書を正式な方式ベースラインとする。詳細展開は確定事項を読み解く補足であり、追加の設計案や具体例はPhase 0で確定する。

### 設計・開発（Phase 0 で追加）

| 文書 | 内容 |
|---|---|
| [利用の手引き](docs/manual/README.md) | 担当者・設計者・管理者 |
| [Docker で本番を動かす手順](docs/operations/docker.md) | 設置、起動、バックアップ、復元、更新 |
| [実環境での確認表](docs/operations/real-environment-check.md) | 環境が用意できたときに行う確認 |
| [Phase 5 完了報告](docs/phase-5/report.md) | 総合検証の結果、確認のお願い |
| [Phase 0 完了報告](docs/phase-0/report.md) | 実施内容、結果、確認のお願い |
| [Phase 1 完了報告](docs/phase-1/report.md) | 結合テストの実施内容、結果、確認のお願い |
| [未解決事項](docs/open-issues.md) | 判断が必要な項目と選択肢、リスク |
| [要求仕様の整合性確認](docs/phase-0/consistency-review.md) | 文書間・既存APIとの不一致 |
| [設計判断の記録（ADR）](docs/adr/README.md) | 技術選定と根拠 |
| [実行状態遷移・障害復旧](docs/design/execution.md) | 状態、遷移、待機、回復 |
| [値の表記・比較・検証ルール](docs/design/value-rules.md) | NULL・空文字・数値・日付、判定 |
| [データベース設計](docs/design/database.md)／[表の一覧](docs/design/database-tables.md) | ER図、制約、性能 |
| [REST API](docs/design/api.md)／[MCP](docs/design/mcp.md) | 契約 |
| [画面一覧・画面仕様](docs/design/screens.md) | 画面、キー操作 |
| [認証・認可・機密保護](docs/design/security.md) | 権限表、脅威と対策 |
| [playwright-api 連携と改修案](docs/design/playwright-api-integration.md) | 調査結果、改修の下書き |
| [Phase別 実装計画](docs/roadmap.md)／[進捗](docs/progress.md) | |
| [テスト計画・検証結果](docs/test-plan.md)／[トレーサビリティ](docs/traceability.md) | |
| [開発環境の構築と運用](docs/operations/development.md) | |
| [配備の手順](docs/operations/deployment.md)／[バックアップと復元](docs/operations/backup-restore.md) | OpenShift・閉域 |

## 開発状況

2027-01-02 時点：Phase 0〜5 の実装と検証を終え、`test` に統合した。`main` への統合は、利用者の承認を得てから行う。確定要求のうち4つは実装していない（[Q-17](docs/open-issues.md)）。実際の AD・IdP・Oracle・Excel・業務システムでの確認は済んでいない（[確認表](docs/operations/real-environment-check.md)）。

開発時は `test` を統合ブランチとして使用し、Phase別ブランチで開発・検証、全Phaseの受入後に正式リリースを `main` に統合する方針です。既存 playwright-api の改修は別Issue/PRで管理します。
