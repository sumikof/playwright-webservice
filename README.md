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

## 開発状況

2026-12-30 時点：要求・方式検討完了。詳細設計と実装は未着手。本リポジトリの初期コミットは設計ドキュメントのみです。正式版の表示名称、具体的な依存ライブラリ・バージョン、性能目標等は詳細設計で確定します。

開発時は `test` を統合ブランチとして使用し、Phase別ブランチで開発・検証、全Phaseの受入後に正式リリースを `main` に統合する方針です。既存 playwright-api の改修は別Issue/PRで管理します。
