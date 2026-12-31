# 実行状態遷移・障害復旧 設計

- 対象: A04、F01、F03、F07 / 作成: Phase 0
- 状態機械の実装: [execution-state.ts](../../packages/shared/src/execution-state.ts)（純粋関数・単体テスト済み）
- 実証: [spikes/durable](../../spikes/durable)（実 playwright-api・実PostgreSQL・プロセス強制終了で9件確認）
- 製品の実装: [apps/server/src/run](../../apps/server/src/run)。結合テスト（並び順の工程、操作・検証・変数設定）が対象。**未実装**: 待機、分岐・並列、中断・再開、手動工程、計画（Phase 2）、照合の自動化（8章）
- 製品での確認: `run.db.test.ts`（障害と権限）、`worker.db.test.ts`（Workerの強制終了）、[verify-real-engine.ts](../../apps/server/scripts/verify-real-engine.ts)（実物の playwright-api と製品のWorker）

## 1. 原則

1. **正本はDB**。`step_execution` の1行が工程の現在を表す。ジョブキューは「この工程を見に行け」という配送だけを担い、失われてもよい。
2. **外部へ送る前に記録する**。要求IDをコミットしてから送信する。応答が消えても「送った可能性がある」ことが残る。
3. **更新系は自動で再送しない**。成否が分からなければ `RECONCILE`（結果確認が必要）で止め、照合または人の確認を求める。
4. **処理状態と判定を分ける**。処理が完了した FAIL はあり得る。期待どおりの業務エラーは PASS。
5. 冪等キーは二重送信を減らすだけで、業務側の exactly-once を保証しない。

## 2. 工程の状態

| 状態 | 画面表示 | 意味 |
|---|---|---|
| BLOCKED | 前工程待ち | 依存する工程が終わっていない |
| READY | 開始可能 | 起動できる。Workerが拾うのを待っている |
| SUBMITTING | 送信中 | 要求IDを保存済み。外部が受け付けたかは未確認 |
| RUNNING | 実行中 | 外部の runId を保存済み。照会中 |
| WAITING | 条件待ち | 待機条件・手動確認を待つ。Workerもブラウザも占有しない |
| RECONCILE | 結果確認が必要 | 外部で実行されたか不明 |
| COMPLETED | 完了 | 処理が終わった（判定は別） |
| ERROR | エラー | 処理できなかった |
| SKIPPED | 対象外 | 選ばれなかった分岐。理由を保存する |
| CANCELLED | 取消済み | 利用者が取り消した |

### 遷移表

`w`＝更新系（未分類を含む）、`r`＝読取系。表にない組合せは例外とし、状態を変えない。

| 現在 | イベント | 次 | 補足 |
|---|---|---|---|
| BLOCKED | 依存がすべて完了 | READY | 合流は、選ばれなかった枝の SKIPPED を完了とみなす |
| BLOCKED | 分岐が選ばれなかった | SKIPPED | |
| READY | 送信開始 | SUBMITTING | 要求IDの記録と同一トランザクション |
| READY | 待機開始 | WAITING | |
| READY | 自システム内で完了 | COMPLETED | 変数設定・検証・分岐 |
| READY | 送る前に失敗 | ERROR | 前工程の出力がない、機密の送信許可がない、値を解決できないなど。何も送っていない |
| SUBMITTING | 受付（202） | RUNNING | runId を保存 |
| SUBMITTING | 受付なし（「満杯」の503、接続不能） | READY | 間隔を空けて再送。外部が受け付けていないことが明確な場合だけ |
| SUBMITTING | 拒否（400・404） | ERROR | 再送しても成功しない |
| SUBMITTING | 同期で結果が返った | COMPLETED / ERROR | 名前付きクエリ。RUNNING を経ない（4.1） |
| SUBMITTING | 応答なし・Worker停止 | w: RECONCILE / r: READY | |
| RUNNING | 成功（passed） | COMPLETED | 出力を変数へ保存 |
| RUNNING | 失敗（failed） | ERROR | w は「更新された可能性あり」を記録 |
| RUNNING | 中断・記録なし（interrupted・404） | w: RECONCILE / r: READY | |
| WAITING | 条件成立 | COMPLETED | **待機工程自体が完了**し、後工程が READY になる。操作工程は WAITING にしない |
| WAITING | 待機失敗 | ERROR | 期限の扱いは 6.3 |
| RECONCILE | 要求ID照会で実行中と判明 | RUNNING | 既存APIの拡張が前提 |
| RECONCILE | 実行済みと確認 | COMPLETED | 後工程が使う出力を、照合結果または人の入力で補う |
| RECONCILE | 未実行と確認 | READY | |
| RECONCILE | 確認不能として終了 | ERROR | |
| ERROR | 再試行 | READY | 更新の可能性がある場合は「未登録を確認した」ことが必須 |
| BLOCKED・READY・WAITING・RECONCILE | 取消 | CANCELLED | |

SUBMITTING・RUNNING は取消できない。外部処理を止める手段が既存APIにないため、結果を回収してから止める。

## 3. 試行の状態

試行の状態は、**利用者の指示（RUN / PAUSE / CANCEL）と工程状態から計算する**。二重管理による矛盾を避けるためで、`execution_attempt.status` は一覧検索用に同じトランザクションで保存する写しである。

判定順: ①取消指示 → 外部処理中なら CANCELLING、なければ CANCELLED ②全工程が終端 → ERROR を含めば ERROR、なければ COMPLETED ③中断指示 → 外部処理中なら PAUSING、なければ PAUSED ④RECONCILE あり ⑤外部処理中または進行中 → RUNNING ⑥WAITING ⑦ERROR ⑧READY。

基準文書との差（`FAILED` を置かない等）は [整合性確認](../phase-0/consistency-review.md) の C-04・C-05、判断は [ADR-0007](../adr/0007-execution-state-model.md)。

### 利用者の操作

| 操作 | 意味 | 試行 |
|---|---|---|
| 中断 | 後続を起動しない。待機条件の評価は続け、通知を取り逃がさない | 同じ |
| 再開 | 保存済みの版・変数・完了工程から続ける | 同じ |
| 取消 | 終了する。再開できない。外部の更新は戻さない | 同じ |
| 工程の再試行 | ERROR の工程だけをやり直す | 同じ |
| 再実行 | 同じケースを最初からやり直す。初回結果は残る | 新しい試行 |
| 再テスト | 改めて実行対象にする | 新しい実行 |

再実行で使う版は 、計画内は計画の固定版、計画外は現在の内容（[Q-13](../open-issues.md)）。更新系を完了済みの試行を再実行するときは、対象の工程名を示して確認を求める（業務データが二重にできるため）。

**試行の終了時刻**: 試行の状態が COMPLETED・ERROR・CANCELLED になった時点で `finished_at` を設定する。工程の再試行では、最新の試行であることを確かめて `finished_at` を NULL に戻す（未完了の試行は1つだけという一意制約により、別の試行が動いていれば失敗する）。再実行は、最新の試行が終了している場合だけ受け付ける。

## 4. 処理の流れ

```mermaid
sequenceDiagram
  participant W as Worker
  participant D as PostgreSQL
  participant P as playwright-api
  W->>D: 工程をロックし READY→SUBMITTING、要求IDを記録、期限を設定
  W->>P: POST /scenarios/{id}/runs（要求ID付き）
  P-->>W: 202 runId
  W->>D: SUBMITTING→RUNNING、runId、次回照会時刻
  loop 照会のたびにWorkerを解放
    W->>P: GET run
    P-->>W: running / passed
  end
  W->>D: 出力・変数・判定・取り込む証跡の一覧、COMPLETED、後工程READY、ジョブ登録
  W->>P: 証跡を取得（工程の処理とは別）
  W->>D: 証跡の保存結果
```

- 外部通信はトランザクションの外で行う。通信中にDBの行ロックを持たない。
- 結果の反映、変数、試行状態、後続ジョブの登録は**1トランザクション**。このため Outbox 表は置かない（[ADR-0002](../adr/0002-job-queue.md)）。
- 行を取り直したとき状態が進んでいれば、自分の結果は捨てる。重複配信されても遷移は一度だけ成立する。
- 証跡は工程の完了と同じトランザクションで `artifact`（`pending`）に記録し、Worker が別に取り込む。判定と後工程は待たない。失敗したら間隔を空けて3回まで試し、だめなら `unavailable` と理由を残す。取り込み中に Worker が止まったら、3分後に別の Worker が引き継ぐ。

### 4.1 名前付きクエリ

`POST /queries/{id}` は同期で結果を返し、runId がない。`kind=query` の操作は同期時に**読取系**と分類するため、RECONCILE にはならない。

| 応答 | 扱い |
|---|---|
| 200 | COMPLETED。行を出力とする（保存は1,000行・1 MBまで。超えた分は件数だけ） |
| 400 | ERROR（入力の不備） |
| 500 | ERROR。行数上限の超過・行の型違い・SQLの失敗を区別できないため、メッセージをそのまま示す |
| 503・504・接続不能 | `readRetry` の回数（既定2回、5秒間隔）だけ再試行し、だめなら ERROR。503 はDB未設定でも返るため、無制限に繰り返さない |

シナリオの 503 は、本文が playwright-api 自身の「Queue is full」のときだけ、受け付けていないことが明確なため、間隔を10秒から最大5分まで広げながら再送する。中継装置も、送信後の切断で 503 を返すことがある。区別できない 503 は「結果不明」とし、更新系は確認を求める。30分続いたら理由を画面に示し、試行は止めない。

## 5. 時間の設定（初期値）

実測に基づく調整対象。環境変数は外部実行の上限 `EXTERNAL_RUN_LIMIT_MINUTES` と、Worker 1つが同時に処理する工程数 `WORKER_CONCURRENCY` だけとし、残りは `engine.ts` の `TIMING` に置く。

| 項目 | 値 | 根拠 |
|---|---|---|
| 送信の応答待ち | 10秒 | 既存APIの受付は検証とディスク記録のみ |
| 送信中の期限（掃引対象） | 30秒（クエリは90秒） | 応答待ち（10秒、クエリは60秒）より必ず長くする |
| 照会間隔 | 1秒から始め最大10秒 | 1操作は数秒。長い操作で負荷を抑える |
| 外部実行の上限 | 30分（全体で1つ。操作ごとの指定は未実装） | 既存APIは結果の書き込みに失敗すると `running` のまま残る。上限を過ぎたら「中断・記録なし」と同じ扱いにする |
| 掃引の間隔 | 5秒 | `next_check_at` の部分索引で軽い |
| pg-boss の生存確認 | 10秒ごと | 強制終了から30.0秒で再配信（実測、監視間隔は既定値）。通常は掃引が先に回復させる |
| 待機条件の再評価 | 既定60秒、条件ごとに10秒以上で指定 | 業務DBへの負荷を抑える |

**同時実行**: 起動前に接続先の行をロックし、`SUBMITTING`・`RUNNING` の工程数（`step_execution_in_flight` 索引）が `system_endpoint.max_concurrency` 未満のときだけ送る。実行単位の上限（`run_batch.max_concurrency`）は未実装で、接続先の上限だけが働く。既存APIの既定並列数は1なので、初期値も1とする。

**空きを待つ工程**: 上限に達して送れない工程は READY のまま待つ（`next_check_at` は空）。1件終わるたびに、先に始めた実行（`queue_no`）から順に空きの数だけ起こす。503 や接続不能で間隔を空けている間は、同じ接続先の他の工程も送らない。5秒ごとの掃引は、予定時刻を3秒以上過ぎた工程と、空きがあるのに待っている工程を起こす。ジョブがすべて失われても、これで進む。

**内部エラー**: 想定外の例外では30秒後にやり直す。送信前の工程は2回続いたら ERROR にし、照会中の工程は外部実行の上限を過ぎたら結果不明にする。1件の失敗が接続先の枠を占有し続けないためである。秘密値を復号できない工程は、何も送らずに ERROR にする。

**自システム内の工程から始まる実行**: 開始の要求の中では進めず、Worker が進める。ジョブが失われたら、60秒後から掃引が拾う。

**同じケースの二重実行**: 同じ環境でより新しい実行があるケースでは、古い実行の工程をやり直せない。開始とやり直しは、実行の行をロックして直列にする。画面は、開始の応答を失ったとき、同じ冪等キーで送り直す。

**期限の後に応答が届いた場合**: 結果確認の状態でも、受付の応答（runId）が届けば照会に戻す。人が先に確定していれば、応答は捨てる。

## 6. 待機

### 6.1 条件の種類

| 種類 | 設定 | 根拠として残すもの |
|---|---|---|
| datetime | 日時（固定、または D0 からの営業日＋時刻） | 評価日時 |
| business_date | 環境の業務日付が指定日以降 | 観測値・取得元・観測時刻 |
| query | 名前付きクエリの結果が条件を満たす | 取得行の要約・実行時刻 |
| batch | バッチの状態が正常終了 | 観測値・取得元 |
| signal | 外部通知の受信 | 通知の内容・受信時刻 |
| manual | 人の確認 | 確認者・コメント |

`all` / `any` で組み合わせる（入れ子は2段まで）。**翌日になっただけではバッチ完了とみなさない。** 状態を取得できない場合は「未成立」とし、取得できない理由を表示する。

### 6.2 外部通知

`external_signal` に保存してから評価する。待機開始より先に届いても失わない。重複は `(環境, キー, dedupe_key)` の一意制約で無視する。受信APIは APIトークン（実行者以上）を要求する。

### 6.3 期限を過ぎたとき

**推奨案: 自動で失敗にせず、待機を続けたまま「期限超過」と表示し、ホームの対応事項に出す。** 基準文書に規定がないため [未解決事項 Q-05](../open-issues.md) で確認する。

## 7. 障害ごとの動作

◎ = 製品コードで試験済み、○ = 実証コードだけで確認。w = 更新系の操作

| 障害 | 検知 | 動作 | 実証 |
|---|---|---|---|
| 受付直後に応答消失 | 送信のタイムアウト・切断 | w: RECONCILE、再送しない | ◎ 実証では12秒後も送信1回 |
| 送信中にWorker強制終了 | 送信中の期限切れ | w: RECONCILE | ◎ |
| 外部実行中にWorker強制終了 | `next_check_at` | 別Workerが照会を再開 | ◎ 実物のAPIで12件。送信12回、実行12回 |
| playwright-api 停止 | 照会の接続失敗 | 照会を続ける（結果不明とはしない） | ◎ |
| playwright-api 再起動 | `interrupted` | w: RECONCILE | ◎ 実物のAPIを強制終了 |
| 外部実行が終わらない | 外部実行の上限 | w: RECONCILE | ◎ |
| 実行記録の消失 | 404 | w: RECONCILE。未実行と決めつけない | ◎ |
| 待機中のWorker停止 | `next_check_at` | 再起動後に評価を再開。変数を維持 | ○ |
| キューの全ジョブ消失 | 掃引 | 正本から再登録 | ◎ |
| ジョブの重複配信 | 行ロック後の状態確認 | 二度目は何もしない | ◎ |
| DBの停止・切替 | 接続エラー | Workerは再接続。未コミットの結果は照会し直す | 未検証（Phase 5） |
| バックアップからの復元 | 運用手順 | SUBMITTING・RUNNING の更新系をすべて RECONCILE にしてから起動 | 未検証（Phase 4） |

## 8. 照合

1. 既存APIが `clientRequestId` に対応していれば、要求IDで照会して自動で確定する（[連携設計](playwright-api-integration.md) の改修案1）。
2. 工程に照合用クエリが設定されていれば、業務キー（受注番号など）で検索し、結果を画面に示す。
3. 最終的な確定は人が行い、根拠と確認者を `step_submission.reconciliation` に残す。「登録済み」とする場合、後工程が使う出力値の入力を必須とする。空欄は拒否し、空文字は `""` と明示させる。

**現在の実装は3だけ**。1は既存APIの改修（[Issue 9](https://github.com/sumikof/playwright-api/issues/9)）が必要で、2は Phase 2 で扱う。画面には送った入力値を示し、人が業務システムで確かめる。

## 9. 工程の設定（`test_step.config`）

式は使わず、構造化した参照だけを保存する。画面では項目を選んで設定する。

```jsonc
// 値の指定（Binding）
{ "from": "const", "value": { "k": "number", "v": "10" } }
{ "from": "ref", "path": "input.qty" }

// operation
{ "inputs": { "customerCode": { "from": "ref", "path": "input.customer" } },
  "outputs": [{ "name": "orderId", "pointer": "/orderId", "sensitive": false }],
  "readRetry": { "max": 2, "intervalSeconds": 5 },
  "reconcile": { "operationId": "…", "inputs": {}, "doneWhen": {} },
  "screenshot": "on_failure" }
// set_variable
{ "set": [{ "name": "total", "value": { "from": "ref", "path": "steps.order.total" } }] }
// wait
{ "condition": { "all": [ { "kind": "business_date", "offset": 1 }, { "kind": "batch", "key": "ACC010" } ] },
  "deadline": { "offset": 1, "time": "12:00" } }
// manual
{ "instruction": "帳票の合計を確認する", "requireComment": true }
// procedure
{ "inputs": { "orderId": { "from": "ref", "path": "steps.order.orderId" } } }
// branch: 条件は value-rules.md の検証ルールと同じ形
{ "cases": [{ "branch": "approved", "when": {} }], "otherwise": "rejected" }
```

| スコープ | 内容 | 書き込み |
|---|---|---|
| input / expected | ケースの値 | 不可 |
| shared | 共通データ | 不可 |
| env | 環境別の値・秘密参照 | 不可 |
| steps.\<工程\>.\<出力\> | 工程の出力 | その工程だけ |
| run | `set_variable` で設定した値、実行ID・業務日付 | 1回だけ |
| local | 子手順の内部 | 子手順の中だけ |

変数は一度だけ書ける（`run_variable` の主キー）。並列工程が同じ名前へ書く定義は、保存時の検査でもエラーにする。

**検査の分担**（Phase 1 の実装）

| 時点 | 内容 | 扱い |
|---|---|---|
| 保存時 | 参照名の重複、先行しない工程・ない列への参照、変数の二重設定、正規表現 | 保存を拒否し、場所を示す |
| 実行前 | 必須入力の未割当と未設定、契約の型、共通データ・環境別の値の有無、機密の送信許可、接続先と操作の有無 | 問題のあるケースだけを実行対象から外し、理由を示す |
| 実行前（警告） | 契約の範囲・選択肢・文字数の違反、検証が1件もない | 示したうえで実行できる |

作りかけの手順も保存できるよう、割当の不足は保存時に拒否しない。循環依存、子手順の循環参照（深さ上限5）、合流に届かない枝の検査は Phase 2。

Phase 1 の工程は並び順に実行し、`config` は `inputs`（操作）と `set`（変数設定）だけを持つ。出力は `outputs` に列挙せず、応答の全項目を `steps.工程.項目` で参照できる。

## 10. 営業日

- D0 の実日付・業務日付は実行開始時に決め、以降は営業日カレンダーから計算する。
- 5種類の日付を別に持つ: 予定（`planned_at`）、実績（`started_at`・`finished_at`）、環境業務日付（`observed_business_date`）、期待業務日付（`expected_business_date`）、データの日付（ケースの値）。
- 操作の直前に環境業務日付を確認し、期待と異なる場合は**送信せず READY のまま**、理由（`reason`）と次に確認する時刻（`next_check_at`）を保存する。画面には「業務日付待ち」と示す。WAITING にはしない（条件成立で完了になり、未送信のまま後工程が動くため）。環境の日付は変更しない。
- 時刻は timestamptz で保存し、業務上の「日」は Asia/Tokyo で判定する（設定で変更可能にする）。
