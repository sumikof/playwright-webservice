# Phase 0 作業計画

- 作成日: 2026-12-30 / ブランチ: `develop/phase-0`（`test` から作成）
- 対象: 開発基盤・基本設計のみ。**Phase 1 の機能実装は含まない。**
- 完了条件（[開発計画書](../development-plan.md)）: 10,000件表示・100行ペーストの実証、UX確認、設計整合性

## 作業と成果物

| # | 作業 | 進め方 | 成果物 |
|---|---|---|---|
| 1 | 既存システム調査 | `playwright-api` の全ソースを読み、実際に起動して契約・障害時挙動を確認 | `docs/design/playwright-api-integration.md` |
| 2 | 要求仕様の整合性確認 | 9文書を突合し、矛盾・曖昧・既存APIとの不整合を列挙 | `docs/phase-0/consistency-review.md` |
| 3 | 技術実証: グリッド | 同一データ（10,000行×40列）で候補を実ブラウザ計測。日本語IME、範囲選択、貼り付けも検証 | `spikes/grid`、ADR |
| 4 | 技術実証: ジョブキュー | 実PostgreSQLでトランザクション一体登録、強制終了からの回復、遅延を計測 | `spikes/queue`、ADR |
| 5 | 技術実証: 認証・MCP | 実LDAPサーバ・OIDC IdPを立てて同一内部ユーザーへの対応付けを検証。MCPは公式クライアントで接続 | `spikes/auth`、`spikes/mcp`、ADR |
| 6 | ER・DBスキーマ | Drizzleで定義し実DBへ適用、制約をテスト | `docs/design/database.md`、マイグレーション |
| 7 | REST / MCP設計 | 契約を定義 | `docs/design/api.md`、`docs/design/mcp.md` |
| 8 | 状態遷移・障害復旧 | 純粋関数の状態機械として実装しテスト。強制終了・応答消失を実プロセスで検証 | `docs/design/execution.md` |
| 9 | 開発基盤 | npm workspaces、型・Lint・単体・DB結合・E2E、CI | ルート設定、`.github/workflows` |
| 10 | UIプロトタイプ | 結合テスト／シナリオの2画面。**データはモック**であることを明示 | `apps/web` |
| 11 | 後続計画 | 既存API改修案、トレーサビリティ、Phase 1〜5計画、未解決事項 | `docs/` 配下 |
| 12 | レビュー・報告 | コードレビュー、指摘修正、再検証、完了報告 | `docs/phase-0/report.md` |

## 進め方の原則

- 実証コードは `spikes/` に隔離し、製品コードと混ぜない。モックを実装済みと扱わない。
- 計測値は、環境と再現コマンドを併記する。未検証のものは「未検証」と書く。
- `playwright-api` は変更しない。必要な改修は提案文書にまとめ、利用者の承認後に別Issue/PRとする。
- 確定要求（F01–F12、A01–A10）は変更しない。判断が必要な点は選択肢と推奨案を示す。
