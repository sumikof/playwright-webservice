# MCP インターフェース設計

- 対象: F12、A05 / 作成: Phase 0 / 実装: Phase 4
- 実証: [spikes/mcp](../../spikes/mcp)（公式クライアントから、同一プロセス内の2インスタンスへ交互に振り分けて確認）。**製品には未実装。**

## 1. 方式

- `POST /mcp`、Streamable HTTP の**ステートレス**構成。セッションを持たないため、どのPodでも処理できる（[ADR-0005](../adr/0005-mcp-transport.md)）。
- 認証は APIトークン（`Authorization: Bearer`）。トークンはプロジェクトに属するので、ツール引数でプロジェクトを指定させない。
- REST と同じ Application Service を呼ぶ。認可・検証・監査・冪等性を別に実装しない。監査の `channel` は `mcp`。
- `Origin` ヘッダーがある要求は許可リストと照合する。
- 役割で使えないツールは一覧に出さない。呼ばれた場合もサービス層で拒否する。
- OAuth によるクライアント認証は対象外とする。対応クライアントの確認は Phase 4。

## 2. ツール

`[R]`＝読取専用（`readOnlyHint`）、`[W]`＝更新。更新系の一括ツールは `dryRun` の既定を **true** とする。

| ツール | 種別 | 権限 | 内容 |
|---|---|---|---|
| `search_assets` | R | V | 仕様・ケース・共通データ・要求を横断検索 |
| `get_spec` | R | V | 手順・列定義・検証 |
| `list_operations` | R | V | 操作と入出力スキーマ、副作用 |
| `query_cases` | R | V | ケースの検索・取得（200件まで） |
| `upsert_cases` | W | D | ケースの一括登録・更新（1,000件まで） |
| `upsert_shared_data` | W | D | 共通データ |
| `upsert_conditions` | W | D | 要求・観点とケースの紐付け |
| `generate_cases` | W | D | 境界値・組合せの生成 |
| `get_coverage` | R | V | 設計・実行・成功の各率と未達の一覧 |
| `validate_spec` | R | V | 実行前検査 |
| `get_plan` | R | V | 計画の一覧、対象、版、進捗 |
| `upsert_plan` | W | D | 計画の作成、対象の追加 |
| `run_cases` | W | E | 実行開始。ケースまたは `planId` を指定。`idempotencyKey` 必須 |
| `get_run` | R | V | 進捗と結果 |
| `control_run` | W | E | 中断・再開・取消・失敗のみ再実行 |
| `get_failure_detail` | R | V | 期待・実測・ログ・証跡の一覧 |
| `get_artifact` | R | V | 画像・ログ（1 MBまで）。Trace は返さず参照先を示す |

**公開しないもの**: 接続先・秘密・利用者・トークンの管理、結果不明の確定、手動判定。人が業務画面を確かめて行う操作だからである。

## 3. 応答

- `structuredContent` と、同じ内容の JSON テキストを返す。
- 失敗は `isError: true` と REST と同じ `code`・`issues`。AIが修正して呼び直せる形にする。
- 大きな結果は件数と `nextCursor` を返す。
- 業務データや画面の文字列は外部由来の内容として区切り、ツール説明へ混ぜない。
