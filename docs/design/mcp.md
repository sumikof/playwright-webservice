# MCP インターフェース設計

- 対象: F12、A05 / 作成: Phase 0 / 実装: Phase 4（`apps/server/src/http/mcp.ts`、試験 `mcp.db.test.ts`）
- 実証: [spikes/mcp](../../spikes/mcp)（公式クライアントから、同一プロセス内の2インスタンスへ交互に振り分けて確認）。製品は、公式クライアントで全ツールを確認した。実際の AI 製品からの接続は未確認。

## 1. 方式

- `POST /mcp`、Streamable HTTP の**ステートレス**構成。セッションを持たないため、どのPodでも処理できる（[ADR-0005](../adr/0005-mcp-transport.md)）。
- 認証は APIトークン（`Authorization: Bearer`）。トークンはプロジェクトに属するので、ツール引数でプロジェクトを指定させない。
- ツールは、**REST の入口を同じプロセスの中で呼ぶ**。認可・検証・監査・冪等性が、作りとして REST と同じになる。監査の `channel` は `mcp`。
- 「資産と実行」のトークンだけが使える。「通知だけ」のトークンとログイン中のCookieは拒む。
- 更新系のツールは、全体を1つのトランザクションで行う。途中で失敗すれば何も残らない。`dryRun` は実際に行ってからすべて取り消し、変わる内容を返す。反映のときと同じ検査を通るため、確かめた後の反映で初めて見つかる誤りがない。業務日付の取得し直しが必要なときは、いったん全て取り消し、トランザクションの外で照会してからやり直す。外部の応答を待つ間にDBの接続を占有せず、取り消す予定の観測をほかの人の実行に使わせない。
- `Origin` ヘッダーがある要求は、`PUBLIC_URL` と一致するときだけ受ける。
- 役割で使えないツールは一覧に出さない。呼ばれた場合もサービス層で拒否する。
- OAuth によるクライアント認証は対象外とする。ヘッダーを指定できるクライアントで使う。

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

- 実行系（`run_cases`、失敗のみ再実行）は `{ started, failed, batches: [{ specId, batchId, started, skippedCount, skipped }] }` を返す。計画の実行は、仕様ごとに複数の実行になる。
- `upsert_cases` `upsert_conditions` `upsert_shared_data` は、利用者が付けるコードやキーで行を探す。省いた項目は変えない。
- `structuredContent` と、同じ内容の JSON テキストを返す。
- 失敗は `isError: true` と REST と同じ `code`・`issues`。AIが修正して呼び直せる形にする。
- 大きな結果は件数と `nextCursor` を返す。
- 業務データや画面の文字列は外部由来の内容として区切り、ツール説明へ混ぜない。
