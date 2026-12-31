# データベース設計

- 対象: A03、A08、F05 / 作成: Phase 0
- 列・制約の一覧とドメイン別ER図: [database-tables.md](database-tables.md)（スキーマ定義から自動生成、56表）
- 定義: `apps/server/src/db/schema`、マイグレーション: `apps/server/drizzle`
- 検証: 実PostgreSQL 16に適用し、制約を [schema.db.test.ts](../../apps/server/test/schema.db.test.ts) で確認（13件）

全Phase分の表を先に定義した。後の Phase で親子関係を作り直さないためであり、**表があることは機能の実装を意味しない。** 各Phaseで必要になった列はマイグレーションで追加する。

## 1. 主要な関係

```mermaid
erDiagram
  project ||--o{ test_spec : ""
  test_spec ||--o{ spec_column : "可変列"
  test_spec ||--o{ test_step : "共通手順"
  test_spec ||--o{ test_case : "1行=1ケース"
  test_step ||--o{ step_dependency : ""
  test_step ||--o{ assertion : ""
  shared_data_set ||--o{ shared_data_row : ""
  test_condition ||--o{ coverage_link : ""
  test_case ||--o{ coverage_link : ""
  test_plan ||--o{ plan_item : ""
  test_case ||--o{ plan_item : ""
  run_batch ||--o{ execution_attempt : "1回の実行操作"
  plan_item |o--o{ execution : ""
  test_case ||--o{ execution : ""
  execution ||--o{ execution_attempt : "再実行で増える"
  asset_revision ||--o{ execution_attempt : "固定した版"
  execution_attempt ||--o{ step_execution : ""
  execution_attempt ||--o{ run_variable : ""
  step_execution ||--o{ step_submission : "送信1回ごと"
  step_execution ||--o{ wait_condition : ""
  step_execution ||--o{ assertion_result : ""
  step_execution ||--o{ artifact : ""
  execution_attempt ||--o{ manual_review : "追記のみ"
```

## 2. 設計上の判断

| 論点 | 決定 | 理由 |
|---|---|---|
| TestCase と DatasetRow | 別表にしない。ケース1行が値を持つ（[ADR-0006](../adr/0006-test-case-and-dataset.md)） | 利用者は1行を1ケースとして編集する。二重保存を避ける |
| 可変列 | 行ごとの JSONB。列定義は `spec_column` | 列はテスト仕様ごとに違う。1件の巨大JSONにはしない |
| プロジェクト分離 | 資産と実行の間の参照を `(project_id, id)` などの**複合外部キー**にする。範囲は2.1 | アプリの認可に漏れがあっても、他プロジェクトの資産を参照する行を作れない |
| 操作の契約 | 操作はシステム単位、提供の有無と現行契約は**接続先単位**（`endpoint_operation`） | 環境ごとに既存APIの版が違う |
| 計画の版固定 | ケースと手順は `plan_item`、子手順・共通データ・環境値は `plan_asset` | 日をまたぐ実行で同じ版を使う。改訂時は `superseded_at` を付け、`asset_change` に記録 |
| 版 | 編集中は通常の表。確定版は `asset_revision` に内容全体を保存し、内容ハッシュが同じなら使い回す | 実行のたびに版が増えない。過去の結果が変わらない |
| 追記のみの表 | `asset_revision` `asset_change` `audit_log` `manual_review` `failure_note` `environment_observation` `run_variable` をトリガーで保護 | 誤ったコードや手作業でも履歴を書き換えられない。`TRUNCATE` も拒否する |
| Outbox | 置かない | キューが同じDBにあり、業務更新と同じトランザクションで登録できる |
| 試行状態 | 導出値を保存する | 一覧の絞込用。正本は指示と工程状態 |
| 秘密値 | `secret` に暗号文と鍵ID。値の列とは排他（検査制約） | 平文を誤って保存しない |
| 主キー | UUID | 環境間の移行で衝突しない |
| 並び順 | 倍精度の `position`。挿入は中間値 | 行の挿入で全行を更新しない。桁が尽きたら振り直す |

### 2.1 DBで保証するプロジェクト分離の範囲

複合外部キーにより、別プロジェクトの行を参照する登録・更新は失敗する。`run_variable` と `manual_review` は、同じ試行の工程しか参照できない。

次は**DBでは保証せず**、Application Service で確認する。

- `step_submission.contract_id`（契約の表が `project_id` を持たない）
- 同じプロジェクト内での食い違い（実行と一括実行の環境、試行とケースの版の組合せ）
- 利用者がプロジェクトに所属しているか
- **読み取り**。外部キーは参照を作るときだけ働く。検索の絞り込みは認可の責任である

列挙値は状態機械の型と `satisfies` で照合し、コードとDBのずれを型検査で検出する。

## 3. 整合性の保証

| 要件 | 仕組み | 試験 |
|---|---|---|
| 同じ実行要求の再送で実行を二つ作らない | `run_batch (project_id, idempotency_key)` 一意 | ○ |
| 同じ実行の試行を同時に二つ動かさない | 未完了の試行への部分一意索引 | ○ |
| 実行のまとまりと試行の対応を失わない | `execution_attempt.batch_id`。再実行は同じ `execution` に、別のまとまりの試行を足す | ○ |
| 並列工程が変数を上書きしない | `run_variable` の主キー | ○ |
| 確定版・履歴を変更できない | トリガー | ○ |
| 証跡がないことを隠さない | 取得済みならファイルとハッシュ、それ以外（取得中を含む）は理由が必須 | ○ |
| 外部IDを二人に結び付けない | `(issuer, subject)` 一意 | ○ |
| 編集の競合 | `version` による楽観ロック | Phase 1（ベンチで動作のみ確認） |

## 4. 権限と保持

- マイグレーション用と実行用でDBユーザーを分ける。実行用には DDL を与えない（pg-boss の表もマイグレーションで作る）。
- 履歴の削除は、`SET LOCAL pws.retention = 'on'` を付けた保持期間処理だけに許す。この設定自体は権限の境界ではなく、誤操作の防止である。
- 削除対象から、終わっていない試行の変数・証跡を除く。期限切れの証跡はファイルだけを消し、行は `expired` として残す。

## 5. 性能

`spikes/db/bench.mjs`。PostgreSQL 16、10仕様×10,000ケース（計100,000件、各40列）、実行500,000件、7回の中央値。Node から見た応答時間（単一接続・同一ホスト）。

| 操作 | 時間 |
|---|---|
| 先頭200行（最新結果つき） | 5.8 ms |
| 9,800行目から200行（位置指定） | 5.0 ms |
| 同（OFFSET） | 101.7 ms |
| 全10,000行のIDと最新結果 | 87.6 ms |
| 可変列（数値）で並べ替え、200行 | 29.7 ms |
| 全列の部分一致検索 | 181.1 ms |
| 最新結果で絞込・件数 | 73.3 ms |
| 全10,000行・全40列 | 213.6 ms |
| 100行の一括保存（版の照合つき） | 6.7 ms |

容量はケース100,000件で218 MB、実行500,000件で152 MB（索引込み）。OFFSET は使わず位置指定とする。可変列の索引は現時点では不要と判断した。同時利用・ネットワーク越しの性能は未計測（Phase 5）。
