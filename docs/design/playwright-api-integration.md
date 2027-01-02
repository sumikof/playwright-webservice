# playwright-api 連携設計と改修案

- 対象: A01、A04、F01、F07、F08 / 作成: Phase 0
- 調査対象: `sumikof/playwright-api` のコミット `937f3fb`。全ソースを読み、実際に起動して確認した。
- **同リポジトリは変更していない。** 改修案は利用者の承認後に、同リポジトリの運用（Issue → Draft PR → Codexレビュー → 承認）で進める。

## 1. 確認した動作

| 項目 | 動作 | 本システムへの影響 |
|---|---|---|
| 受付 | 202 と runId。満杯・停止処理中は 503 | 503 は「受け付けていない」と扱える |
| 状態 | queued / running / passed / failed / interrupted | 照会でそのまま使える |
| `failed` の範囲 | 例外・時間切れ・戻り値の型違いが区別されない | 業務エラーは `data` で返してもらう。`failed` は ERROR とする |
| 時間切れ | 応答は `failed` だが、業務側の登録は済んでいる可能性がある | 更新系は「更新された可能性あり」と記録 |
| 再起動 | 実行中だった run は `interrupted` | 更新系は RECONCILE |
| 要求ID | なし | 応答が消えると runId を知る方法がない |
| `params` の保存 | `runs/<id>/meta.json`・`result.json` と照会応答に**平文**で残る | パスワードも残る |
| Trace | 失敗時に必ず取得し、入力値を含む。**平文のパスワードを実際に確認した** | 3章 |
| 画像 | 失敗時は必ず。成功時はシナリオの `ctx.screenshot()` | 呼び出し側から指定できない |
| 保持 | 起動時に新しい50件だけ残す。配備例では一時領域 | 完了後すぐに証跡を取り込む |
| 認証 | なし | NetworkPolicy か認証プロキシが必要 |
| 取消 | なし | 実行中の工程は取り消せない |
| 版 | 取得手段なし | 契約（スキーマ）のハッシュだけ記録できる |
| 副作用 | 宣言なし | 管理者が目録で分類。未分類は更新系 |
| 契約 | `/doc`（OpenAPI 3.0.0）。`summary` は `/scenarios` にだけある | 両方を突き合わせて同期 |
| 並列 | 既定1、待ち行列100 | 接続先ごとの上限で調整 |
| ブラウザ | 実行ごとに新しい Context | 操作をまたぐログイン状態は引き継げない（[Q-12](../open-issues.md)） |
| 入力エラー | 400、項目の詳細なし | 本システム側で契約を使って事前に検査し、項目を示す |

既存APIの軽微な問題: `submit()` で保存後に待ち行列へ入れられないと `queued` の記録が残る（`src/core/run/service.ts`）。`finish()` の書き込みに失敗すると `running` のまま残る（`src/core/run/queue.ts` が例外を握りつぶす）。改修案1で合わせて直すことを提案する。

## 2. PlaywrightApiClient

接続処理はこの1モジュールに集め、汎用の実行エンジン抽象は作らない（A01）。

| メソッド | 対象 | 時間上限 |
|---|---|---|
| `fetchCatalog` | `/scenarios` `/queries` `/doc` | 10秒 |
| `submit` | `POST /scenarios/{id}/runs` | 10秒 |
| `getRun` | `GET /scenarios/{id}/runs/{runId}` | 10秒 |
| `downloadArtifact` | `GET /runs/{runId}/artifacts/{name}` | 120秒、上限200 MB |
| `runQuery` | `POST /queries/{id}` | 60秒 |
| `health` | `GET /health` | 5秒 |

- 接続先は管理者が登録した基底URLだけ。リダイレクトは追わない。応答の `artifact.url` は使わず、名前から組み立てて検証する。
- `submit` の結果は「受付」「受け付けていない」「拒否」「不明」の4つ。**判断できないものはすべて「不明」**とする。
- 名前付きクエリは同期時に読取系と分類し、回数を限って自動再試行する（[execution.md](execution.md) 4.1）。

### 契約の同期

`/scenarios`・`/queries` で一覧を、`/doc` で入出力スキーマを**接続先ごとに**取得し、内容ハッシュが変われば `operation_contract` に版を追加する。接続先ごとの現行契約と有無は `endpoint_operation` に持つ（環境によって既存APIの版が違うため）。消えた操作は削除せず `missing_since` を記録する。テスト仕様は、実行する環境の契約で検査する。反映前に、追加・変更・消失と影響するテスト仕様を示す。

## 3. 既存APIを改修するまでの運用

| 制約 | 本システム側の対応 |
|---|---|
| 応答消失時に照会できない | 必ず RECONCILE で止める。照合クエリか人の確認で確定 |
| Trace に機密が残る | 機密入力を含む操作では Trace を**取り込まず** `withheld`（理由つき）とする。取り込む場合も閲覧は設計者以上 |
| 照会応答に `params` が含まれる | 受信直後に捨て、保存もログ出力もしない |
| 既存API側の `runs/` に平文が残る | **本システムでは防げない。** 接続先ごとに「機密の送信を許可」を管理者が明示する（[Q-04](../open-issues.md)） |
| 画像の取得を指定できない | 操作の設定に「成功時の画像はシナリオ側の実装による」と表示 |
| 認証なし | NetworkPolicy で本システムからの通信だけを許可 |

## 4. 改修案（Issue の下書き）

**2027-01-02 の方針: playwright-api の修正が必要なものは、今は対応しない。** 課題と対応内容は Issue 9〜13 に書いた。

優先順位は、本システムのどのPhaseで必要かによる。いずれも**既存の呼び出し方を変えない追加**とする。

### 改修案1: クライアント要求IDと照会 【必須・Phase 1 で必要】（[起票済み](https://github.com/sumikof/playwright-api/issues/9)）

- **目的**: 応答が消えたとき、二重登録をせずに結果を確定する（AT-07）。
- **変更**: `POST /scenarios/{id}/runs` で `X-Client-Request-Id`（UUID）を受け付け、`meta.json` に保存。同じIDの再送には新しく実行せず既存の runId を 202 で返す。`GET /runs?clientRequestId=` を追加。
- **対象**: `src/core/run/{service,store,types}.ts`、`src/core/http/routes/scenarios.ts`
- **条件**: 同時に届いた同じIDでも実行は1回。再起動後も照会できる（ディスクから索引を作る）。保存領域が消えた場合は「見つからない」であり、「実行していない」を意味しないことを契約に書く。
- **影響**: 既存利用者には変化なし。`runs/` を永続領域に置かないと効果が限られる。
- **本システム側**: `system_endpoint.capabilities` に `clientRequestId` を登録し、対応時だけ自動照合する。

### 改修案2: 機密項目の指定とマスク 【必須・機密を扱う前に必要】（[起票済み](https://github.com/sumikof/playwright-api/issues/10)）

- **目的**: パスワード等を保存・応答・Trace に残さない（A06、F08）。
- **変更**: `defineScenario` に `sensitiveParams: string[]` を追加。該当項目は `meta.json`・`result.json`・照会応答で `"***"` にする。該当項目を持つシナリオは既定で Trace を取得しない（`/doc` の `x-sensitive` でも公開）。
- **対象**: `src/core/scenario.ts`、`src/core/run/{runner,store}.ts`、`src/core/http`
- **条件**: 失敗時に `runs/<id>/` の全ファイルを検索して、入力した値が見つからないこと。エラーメッセージとスタックも対象。
- **制約**: 画面に表示された機密の画像は対象外。

### 改修案3: 証跡取得の指定 【推奨】（[起票済み](https://github.com/sumikof/playwright-api/issues/13)）

- **変更**: 実行要求のヘッダーか予約項目で `trace: off | on_failure`、`screenshot: off | on_failure | always` を受け付ける。既定は現状どおり。
- **対象**: `src/core/run/runner.ts`

### 改修案9: 実行ログを返す 【推奨】（[起票済み](https://github.com/sumikof/playwright-api/issues/12)）

- **変更**: 実行ごとのログを証跡（`kind: log`）として返す。
- **本システム側**: 証跡の種類を `screenshot` と `trace` だけで検査しているため、先に `log` を受け取れるようにする。先に API 側が返し始めると、実行結果を読めなくなる。

### 改修案4: 版と副作用の公開 【推奨・Phase 1〜2】

- **変更**: `GET /health` か `GET /version` で Git SHA・イメージ版を返す。`defineScenario` に `sideEffect: 'read' | 'write'` を追加し `/scenarios` で公開。
- **効果**: 実行した版を結果に残せる。管理者による手作業の分類が不要になる。

### 改修案5: サービス間認証 【実環境の利用前に必要】

- **変更**: 環境変数で共有トークンを設定した場合だけ `Authorization: Bearer` を必須にする。`/health` は除く。
- **代替**: 認証プロキシと NetworkPolicy。基盤側の方針で選ぶ。

### 改修案6: 保持期間と失敗の分類 【任意・Phase 2】

- **変更**: 保持件数に加えて日数を指定。`error.kind`（`timeout` / `schema_mismatch` / `exception` / `browser`）を追加。
- **効果**: 複数日の試験で記録が消えない。失敗原因の初期分類に使える。

### 改修案8: 対象DBとして PostgreSQL に対応 【対象が PostgreSQL のシステムで必要】（[起票済み](https://github.com/sumikof/playwright-api/issues/11)）

- **目的**: 本システムは対象のDBへ直接接続しない。PostgreSQL を使うシステムでも、DBの確認、業務日付、バッチ状態の取得を名前付きクエリで行えるようにする。
- **変更**: `DB_DIALECT=postgresql` と接続設定を追加。入力・応答・エラーの契約は変えない。
- **条件**: 読み取り専用トランザクションで実行する（`WITH` の中で更新できるため、文の先頭の検査では足りない）。数値と日時の変換規則を決める。
- **本システム側**: 変更なし。DBの種類を意識しない。

### 改修案7: 取消 【任意・後で判断】

- 待ち行列中の取消は安全。実行中の取消は業務側の成否が不明になるため、本システムでは RECONCILE になる。効果が限られるので、先の改修後に判断する。

## 5. シナリオの書き方（対象システム側への依頼事項）

1. 業務エラー（入力エラーのメッセージ表示など）は例外にせず `result` の項目で返す。例: `{ status: 'rejected', messageCode: 'E-QTY-RANGE' }`
2. 型の境界を試す項目は、`params` を `z.string()` で受ける。`z.number()` にすると、文字を入力するケースが画面に届く前に 400 になる。
3. 登録した業務キー（受注番号など）を必ず返す。後工程への引継ぎと照合に使う。
4. 1つのシナリオで行う登録は1回にする。途中で失敗したときの状態を判断しやすくする。
5. 登録の有無を業務キーで調べる名前付きクエリを用意する。

## 6. 未確認

実Oracle、実業務画面での所要時間、RemoteブラウザとTraceの組合せ、`runs/` を永続領域に置いた場合の性能。
