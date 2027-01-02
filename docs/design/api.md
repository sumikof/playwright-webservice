# REST API 設計

- 対象: A05、F12 / 作成: Phase 0
- **実装済み: 認証、利用者、プロジェクト、所属、個人設定**、環境、接続先、環境別の値、秘密値、操作の目録と同期、フォルダ、テスト仕様、列の定義、ケース、共通データ、変更履歴、手順と検証、実行前検査、実行・取消・結果の確定・通知・証跡（Phase 1）、Phase 2〜4 の一覧のすべて。
- 契約の正本は、実装後は Zod 定義から生成する OpenAPI（`/api/openapi.json`）とする。

## 1. 共通規約

| 項目 | 規約 |
|---|---|
| 基底 | `/api/v1`。資産は `/api/v1/projects/{pid}/…` |
| 認証 | 画面: セッションCookie。外部: `Authorization: Bearer pws_…` |
| CSRF | Cookie 認証の更新系は `X-CSRF-Token` 必須。加えて `Sec-Fetch-Site` を確認 |
| 要求ID | `X-Request-Id`。なければ採番し、応答・ログ・監査に残す |
| 他プロジェクト | 権限がない場合も存在しない場合も **404**（存在を知らせない） |
| 形式 | JSON。日時は ISO 8601（UTC）、日付は `YYYY-MM-DD`、数値のケース値は文字列 |
| 一覧 | `?limit=&cursor=`（既定50、上限200）。応答は `{ items, nextCursor }` |
| 競合 | 単体は `ETag` と `If-Match`、一括は行ごとの `version`。不一致は 409 と現在の値 |
| 冪等性 | 実行開始・一括更新・取込は `Idempotency-Key` 必須。同じキーで内容が違えば 422 |
| 試し実行 | 一括更新・取込・生成は `?dryRun=true`。検証結果と差分だけを返す |
| 本文の上限 | 通常 1 MB、一括 20 MB・20,000行、取込ファイル 20 MB |

### エラー

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "入力内容に誤りがあります", "requestId": "…",
  "issues": [{ "path": "rows.12.values.qty", "message": "数値として読めません" }] } }
```

| HTTP | code | 場面 |
|---|---|---|
| 400 | VALIDATION_FAILED | 形式・型の誤り。NUL 文字と、途中で切れた文字（対にならないサロゲート）も拒否する |
| 401 | UNAUTHENTICATED | 未ログイン・トークン失効 |
| 403 | FORBIDDEN / CSRF_FAILED | プロジェクトには所属するが操作権限がない |
| 404 | NOT_FOUND | 存在しない、または所属していない |
| 409 | CONFLICT | 版の不一致。`current` を付ける |
| 409 | INVALID_STATE | 現在の状態では受け付けられない操作 |
| 422 | PRECONDITION_FAILED | 実行前検査の不合格、冪等キーの不一致 |
| 429 | RATE_LIMITED | ログイン試行の制限、パスワード照合の待ちが100件を超えたとき |
| 503 | NOT_READY | DBに接続できない |

一括更新は**全件成功か全件不成立**とする。一部だけ反映して成功と返さない。

## 2. ケース表の読み書き

10,000件を扱う中心部なので、方式を先に定める。

1. `POST …/specs/{id}/cases/query` は、該当する**全件のIDと最新結果**を順序どおり返す（10,000件で 42 ms）。
2. 画面は `POST …/cases/batchGet`（1,000件まで）を先頭から順に呼び、届いた行から表示する。全件がそろうまで行の追加と保存は止める。
3. 検索・絞り込み・貼り付け・元に戻すは、画面が持つ全件に対して行う。編集のたびにサーバーを待たない。
4. 保存は `POST …/cases/batchUpdate` で差分だけを送る。

```json
{ "creates": [{ "id": "画面が採番したUUID", "afterId": "直前の行のIDかnull", "code": "A-1", "name": "", "note": "", "tags": [], "values": {} }],
  "updates": [{ "id": "…", "version": 3, "name": "変更した項目だけ", "values": { "qty": { "k": "number", "v": "10" }, "msg": { "k": "unset" } } }],
  "deletes": [{ "id": "…", "version": 1 }] }
```

- 応答は `{ versions: { ID: 新しい版 } }`。
- 行のIDは画面が決める。保存の前後でIDが変わらず、元に戻す操作や再送が単純になる。削除済みのIDを `creates` に入れると、その行を戻す。
- 応答を失った保存は、同じ `Idempotency-Key` で送り直す。

競合時は 409 で該当行の現在の値を返す。画面は「自分の値・相手の値」をセル単位で示し、利用者が選ぶ。別のセルを編集していた場合も、自動では統合しない（行単位の版を使うため）。頻度が高ければ Phase 3 でセル単位の統合を検討する。

計測（10,000件 × 40列、開発機）: 最初の行の表示 0.3秒、全件 0.5秒、10,000件の追加 2.8秒、10,000件の更新 1.8秒、100件の更新 39 ms。

## 3. 一覧

権限: V=閲覧者、E=実行者、D=設計者、A=プロジェクト管理者、S=システム管理者。上位は下位を含む（S はプロジェクトの管理と設定だけで、資産の閲覧には所属が必要）。以下 `…` は `/api/v1/projects/{pid}`。

### Phase 1

| メソッド | パス | 権限 | 内容 |
|---|---|---|---|
| POST | `/api/v1/auth/login` `/auth/logout` `/auth/password` | – | ローカルログイン、自分のパスワードの変更 |
| GET | `/api/v1/me` | – | 自分と所属・役割・CSRFトークン |
| PUT | `/api/v1/me/preferences/{scope}` | – | 列・ペイン配置 |
| GET POST PATCH | `/api/v1/projects` | S | プロジェクト |
| GET POST PATCH | `/api/v1/users` `/users/{id}/password` | S | 利用者、パスワードの再設定 |
| GET PUT DELETE | `…/members/{userId}` `…/member-candidates` | A・S | 所属と役割、追加できる利用者の検索 |
| GET POST PATCH | `…/systems` `…/environments` | V / A | 対象システム、環境 |
| PUT | `…/environments/{id}/endpoints/{systemId}` | A | 接続先 |
| PUT | `…/environments/{id}/values/{key}` | A | 環境別の値 |
| GET PUT DELETE | `…/secrets/{name}` | A | 値は返さない。名前・更新日時だけ |
| POST | `…/environments/{id}/endpoints/{systemId}/check` | A | 疎通確認 |
| POST | `…/environments/{id}/endpoints/{systemId}/sync` | D | 接続先ごとの操作の同期。`dryRun` で差分 |
| GET PATCH | `…/operations` | V / D | 操作目録、副作用の分類（A） |
| GET POST PATCH | `…/folders` `…/specs` | V / D | ツリー、テスト仕様 |
| PUT | `…/specs/{id}/definition` | D | 列・手順・検証をまとめて保存 |
| POST | `…/specs/{id}/check` | V | 実行前検査。環境とケースを指定し、実行できる件数と理由を返す |
| POST | `…/specs/{id}/cases/query` `/batchGet` | V | 2章 |
| POST | `…/specs/{id}/cases/batchUpdate` | D | 2章 |
| GET | `…/specs/{id}/cases/export` | V | 全ケースのCSV。機密の列は伏せる。監査に残す |
| POST | `…/specs/{id}/cases/import` | D | CSVを取り込むと変わる内容（追加・変更・注意・誤り）を返す。**保存はしない**。反映は `batchUpdate` で行う |
| GET | `…/export` | V | 資産の出力。`format=xlsx\|json`、`sections`、`specIds` で絞る。機密の値は伏せる。監査に残す |
| POST | `…/export` | V | 同じ出力を、本文の指定で行う。仕様を多く選ぶとURLに入りきらないため、画面はこちらを使う |
| POST | `…/imports` | D | Excel か JSON を本文にして送ると、取り込むと変わる内容と取込のIDを返す。**反映はしない**。誤りは場所を付けてまとめて返す |
| POST | `…/imports/{id}/apply` | D | 確かめた取込を反映する。本人だけ、24時間以内。確かめた内容と変わっていれば 409 で、何も反映しない。再送しても二重に反映しない |
| GET POST PATCH | `…/shared-data` `…/shared-data/{id}` | V / D | 共通データの集合 |
| GET POST | `…/shared-data/{id}/rows` `…/rows/batchUpdate` | V / D | 共通データの行。ケースと同じ形式（環境別の上書きを含む） |
| GET | `…/references` | V | 参照できる値の一覧（共通データ、環境別の値） |
| GET | `…/specs/{id}/history` `…/cases/{id}/history` `…/shared-data/{id}/history` | V | 変更履歴（項目ごとの前後） |
| POST | `…/batches` | E | 実行開始（ケースIDの配列、または検索条件＋件数）。`fresh=true` で新しい実行として数え直す。失敗のみの再実行は、対象のケースIDか `verdicts` の条件で指定する |
| GET | `…/batches` | V | 実行のまとまりと進捗。`specId` `id` で絞る |
| GET | `…/batches/{id}/attempts` | V | 実行のまとまりに含まれるケースと結果 |
| GET | `…/cases/{id}/attempts` | V | ケースの試行の一覧 |
| GET | `…/attempts/{id}` | V | 工程・検証結果・変数・送信の記録・証跡の一覧 |
| POST | `…/batches/{id}/cancel` `…/attempts/{id}/cancel` | E | 取消 |
| POST | `…/step-executions/{id}/reconcile` `/retry` | E | 結果不明の確定、工程の再試行 |
| GET | `…/artifacts/{id}/content` | V（制限付きは D） | 証跡の本文。画像以外は保存用に返す。Trace の閲覧は監査に残す |
| GET | `…/events` | V | SSE |

`POST …/batches` で検索条件を指定する場合は、画面に表示した件数を `expectedCount` で送る。サーバーの件数と違えば 409 とし、意図しない全件実行を防ぐ。

### Phase 2

| メソッド | パス | 権限 | 内容 |
|---|---|---|---|
| GET POST PUT DELETE | `…/calendars` | V / A | 営業日カレンダー。使用中のものは消せない |
| GET | `…/environments/{id}/state` | V | 業務日付とバッチの現在の状態、取得の方法 |
| PUT DELETE | `…/environments/{id}/state/source` | A | 取得の方法（名前付きクエリ、「参照だけ」の画面操作、または手動登録・通知） |
| POST | `…/environments/{id}/state` `/state/refresh` | E | 手動の登録（トークン可）、今すぐ取得。画面操作で知る状態は `pending` を返すので、結果が出るまで数秒おきに呼ぶ |
| POST | `…/environments/{id}/signals/{key}` | E | 外部通知の受信（トークン可）。`dedupeKey` が同じ二度目は無視。環境ごとに1分600件を超えると 429 |
| GET | `…/environments/{id}/signals` | V | 最近の通知 |
| GET POST | `…/tokens` `…/tokens/{id}/revoke` | V | 自分のトークンの発行・一覧・失効。管理者は全員の分を扱う。`scope` は `notify` か `api`。本文は発行の応答でだけ返す |
| POST | `…/batches/{id}/pause` `/resume`、`…/attempts/{id}/pause` `/resume` | E | 中断・再開。バックアップから復元した実行の再開には `confirmedRestored` が必要で、APIトークンではできない |
| POST | `…/wait-conditions/{id}/confirm` | E | 人の確認 |
| POST | `…/step-executions/{id}/accept-date` | E | 予定を過ぎた業務日付のまま続ける。理由が必須 |
| GET | `…/attention` `…/open-scenarios` | V | 人の対応を待つ工程、終わっていないシナリオ |
| GET POST PATCH | `…/plans` `…/plans/{id}` | V / D | 計画。環境は開始の前だけ変えられる |
| GET POST | `…/plans/{id}/items` `/items/batchUpdate` | V / D | 対象の一覧と、追加・除外。`addSuiteIds` は、その時点のスイートの中身を写す |
| POST | `…/plans/{id}/items/schedule` | D | 担当と予定日。省いた項目は変えず、null は消す。`spread` は期間の営業日に、表の順で均等に割り振る |
| GET | `…/plans/{id}/report` | V | 結果報告書（Excel）。概要・ケース結果・日別・担当別・仕様別・網羅性・失敗の原因・再テスト・証跡一覧。監査に残す |
| GET | `…/plans/{id}/evidence` `/evidence/summary` | V（`restricted` は D） | 証跡のZIPと、その件数・大きさ。`all` `failed` `specId` で絞る。監査に残す |
| GET | `…/plans/{id}/progress` | V | 進捗。全体・担当別・仕様別・日別、シナリオの営業日ごと |
| GET | `…/assignees` | V | 担当にできる人（実行者以上の有効な利用者） |
| GET POST PATCH | `…/suites` `…/suites/{id}` `/items` `/items/batchUpdate` | V / D | スイート |
| GET POST | `…/requirements` `…/conditions` `/batchUpdate` | V / D | 要求と観点。ケースの一括保存と同じ形式（版番号・再送キー） |
| GET POST | `…/conditions/links` | V / D | 観点とケースの結び付け |
| GET | `…/coverage?specId=&planId=` | V | 網羅性。率は `{ n, of }` の件数で返す。生成の条件は機密を含みうるため、件数だけを返す |
| GET POST | `…/specs/{id}/generations` | D | 条件・乱数の種・版を記録し、作ったケースを返す。**ケースは保存しない**。保存は `cases/batchUpdate` に `generationId` を付けて行う |
| POST | `…/attempts/reviews` | E | 手動判定。`attemptIds` でまとめて記録する。`verdict: null` は取り消し。終わった最新の試行だけが対象で、1件でも外れれば何も記録しない |
| POST | `…/attempts/failure-notes` | E | 失敗の原因と外部障害票。障害票のURLは http(s) だけ |
| POST | `…/plans/{id}/freeze` | D | 現在の内容を固定する。最初の1回で計画を開始 |
| POST | `…/plans/{id}/check` | E | 実行する前に、固定した版の更新系の操作、実行済みの件数、日付の予定、設定の不足を返す |
| POST | `…/plans/{id}/run` | E | 固定した版で実行する |
| GET POST | `…/{specs・cases・shared-data}/{id}/revisions/{rev}` `/restore` | V（ケースと共通データは D）/ D | 過去の版の内容と、現在の内容としての復元（履歴は残る） |
| GET | `…/specs/{id}/usages` `…/shared-data/{id}/usages` | V | 共通手順・共通データの利用箇所 |

`GET …/batches` は `open=true` で終わっていないものだけを返し、`specKind`（仕様の種類）と `paused`（中断中の件数）を含む。「通知だけ」のAPIトークンは通知と状態の登録だけに使え、ほかのAPIは拒む。「資産と実行」のトークンでできることは [security.md](security.md) 3章。

### Phase 4

| メソッド | パス | 権限 | 内容 |
|---|---|---|---|
| GET | `/auth/methods` | – | 使えるログインの方法と、画面に出す名前 |
| POST | `/auth/login` | – | `method` は `local`（既定）か `ldap` |
| GET | `/auth/oidc/start` `/auth/oidc/callback` | – | OIDC。終わると `/?login=<結果>` へ移る |
| POST | `/auth/oidc/link` | 本人 | ログイン中の本人が、OIDC のアカウントを加える |
| GET DELETE POST | `/pending-identities` `/{id}` `/{id}/accept` | システム管理者 | 初めてログインした人。`accept` は `userId` を付けると既存の利用者へ、省くと新しい利用者へ結び付ける |
| DELETE | `/users/{id}/identities/{identityId}` | システム管理者 | 結び付けを外す |
| POST | `/identities/import` | システム管理者 | 一括の結び付け。`dryRun` で確かめる。1件でも誤りがあれば何も変えない |
| GET POST DELETE | `…/group-mappings` `/{id}` | A | グループと役割の対応 |
| GET | `…/search?q=&types=` | V | 仕様・ケース・共通データ・要求・観点・スイート・計画の横断検索 |
| GET | `…/audit` `/audit/actors` `/audit/export` | A | プロジェクトの監査。`from` `to` `actorId` `action` `outcome` で絞る |
| GET | `/audit` `/audit/actors` `/audit/export` | システム管理者 | ログイン・利用者・プロジェクト・所属の監査 |
| GET PUT | `…/retention` `/retention/preview?days=` | A | 証跡の保持期間と、変えたときに消える量 |
| PUT | `…/attempts/{id}/keep-evidence` | E | 期限が来ても証跡を残す |
| POST | `/mcp`（`/api/v1` の外） | トークン | [MCP](mcp.md) |

## 4. 進捗の通知（SSE）

`GET …/events` は、プロジェクト内の実行に変化があったことだけを `event: change`（データは `{}`）で送り、画面は通常のAPIで取り直す。通知に業務データを載せないので、認可は取得側の一か所で済む。

- Pod をまたぐ配信は PostgreSQL の LISTEN/NOTIFY。更新と同じトランザクションで NOTIFY する。
- 20秒ごとに空の通知を送る。接続の直後に必ず1回通知し、切断中の取りこぼしを補う。
- 10分で接続を閉じる。ブラウザが自動でつなぎ直し、そのときにログインと権限を確かめる（接続中の失効は、最長10分は「変化があった」ことだけが届く）。
- 画面は、隠れたタブの接続を閉じる。取り直しにかかった時間の3倍（0.3〜5秒）は次の取得を待つ。
- OpenShift Route のタイムアウトは120秒にする（`deploy/openshift/route.yaml`）。実際の Route では未確認（V-05）。
