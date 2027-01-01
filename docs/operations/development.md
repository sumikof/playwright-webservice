# 開発環境の構築と運用手順

開発環境の手順。本番は [配備の手順](deployment.md) と [バックアップと復元](backup-restore.md)。

## 必要なもの

Node.js 24（`.nvmrc`）、PostgreSQL 16（Docker があれば付属の設定で起動できる）。

## 初回

```bash
npm ci
```

```bash
cp .env.example .env
```

```bash
npm run db:up && npm run db:migrate
```

最初のシステム管理者を作る。パスワードは標準入力から渡す（下の例は入力を求め、履歴に残さない）。ログインできなくなったときの再設定にも使う。

```bash
read -rsp 'password: ' P && printf '%s' "$P" | npm run admin:set -- admin; unset P
```

## 起動

```bash
npm run dev:web
```

画面は http://localhost:5173 で開く。API（下の `dev:server`）へ中継する。

```bash
npm run dev:server
```

`http://localhost:8080/readyz` が 200 になれば、DB接続とマイグレーションは正常。

```bash
npm run dev:worker
```

画像と Trace は `ARTIFACT_DIR`（既定の見本は `.data/artifacts`）に保存する。API と Worker に同じ場所を指定する。指定しないと、取り込まずに理由だけを残す。

Worker がないと、実行は「順番待ち」のまま進まない。複数起動してもよい。接続先への同時実行数は、画面の「環境・設定」で決める。秘密値を使うには、API と Worker に同じ `SECRET_KEYS` を渡す。

## 検査

| コマンド | 内容 | 必要なもの |
|---|---|---|
| `npm run check` | 静的検査・型・ビルド・単体・DB結合 | PostgreSQL |
| `npm test` | 単体試験 | なし |
| `npm run test:db` | 実DBでの制約試験。専用DBを作り、終了時に消す | PostgreSQL（DB作成権限） |
| `npm run test:e2e` | 画面試験。専用DB `pws_e2e` を作り直し、実サーバーに接続する。先に `npm run build` が必要 | Chromium、PostgreSQL |

実物の playwright-api と製品の Worker で通しの確認をする（約2分、最長で4分ほど。専用DB `pws_real` を作り直す）。先に `npm run build` と、playwright-api 側の `npm ci` が必要。

```bash
PLAYWRIGHT_API_DIR=../playwright-api DATABASE_URL=postgres://pws:pws@localhost:5432/pws_dev npx tsx --conditions=development apps/server/scripts/verify-real-engine.ts
```

イメージを作り、本番と同じ制約（任意のUID、読み取り専用、外部通信なし）で動くことと、バックアップからの復元を確かめる（約1分。Docker が必要）。

```bash
docker build --provenance=false -t pws:test . && deploy/smoke.sh pws:test
```

配備の定義を、手元の Kubernetes（kind）へ適用して確かめる。

```bash
deploy/test/run.sh
```

性能目標（[Q-09](../open-issues.md)）の計測（約40秒）。画面試験とは専用DBを共有するため、同時に実行しない。先に `npm run build` が必要。

```bash
npm run test:perf
```

Chromium は `npx playwright install chromium` で入れる。導入済みのものを使う場合は `PW_CHROMIUM` に実行ファイルのパスを指定する。DBの接続先を変える場合は `DATABASE_URL` を指定する。

## 接続するときの注意

アプリはDBへの接続時に `jit=off` と `max_parallel_workers_per_gather=0` を指定する。間に PgBouncer などを置く場合は、`options` を受け付ける設定にするか、DBの利用者に同じ値を設定する。

## 外部からの通知

「環境・設定」で APIトークンを発行し、夜間バッチなどの最後に呼ぶ。同じ `dedupeKey` の再送は無視するため、失敗したら何度送ってもよい。環境のIDは `GET …/environments` で調べる。

```bash
curl --fail -X POST "$PWS_URL/api/v1/projects/$PROJECT_ID/environments/$ENVIRONMENT_ID/signals/NIGHT_DONE" -H "Authorization: Bearer $PWS_TOKEN" -H 'Content-Type: application/json' -d '{"dedupeKey":"2026-10-01"}'
```

## スキーマの変更

1. `apps/server/src/db/schema` を編集する。
2. `npm run db:generate` でマイグレーションを作り、SQLを読んで確認する。適用済みのファイルは書き換えない（Phase 0 の間だけ、どこにも適用していないことを前提に初期の版へまとめ直した。以前の `develop/phase-0` で作ったDBは作り直す）。
3. `npm run db:doc` で表の一覧を更新する。
4. `npm run test:db`。

生成物の更新漏れは CI で検出する。

## ブランチ

| ブランチ | 用途 |
|---|---|
| `main` | 正式版と初期設計。全Phaseの承認まで実装を入れない。マージの前に、必ず利用者の承認を得る |
| `test` | 統合。Phaseごとに、試験とレビューの後に統合。利用者の承認は不要（2027-01-01 の指示） |
| `develop/phase-N` | 各Phaseの開発。`test` から作る |

`playwright-api` の変更は、そのリポジトリの Issue と PR で扱う。

## 困ったとき

| 症状 | 確認すること |
|---|---|
| 実行が「順番待ち」のまま | Worker の起動、接続先の同時実行数、接続先が 503 を返していないか（混雑時は最大5分の間隔で送り直す） |
| `/readyz` が 503 | DBの起動、`DATABASE_URL`、`npm run db:migrate` |
| 画面試験でブラウザが見つからない | `npx playwright install chromium` または `PW_CHROMIUM` |
| シナリオの工程が「業務日付待ち」のまま | 「環境・設定」の業務日付とバッチ。取得できない理由が出ていれば、照会の設定か接続先を直す。手動登録の環境では、日付を進める登録が必要 |
| 待機が進まない | 「進行状況」で工程を選び、成り立っていない条件と最終確認の時刻を見る。通知は「環境・設定」の「最近の通知」で、キーと届いた時刻を確かめる（実行を始める前に届いた通知は使わない） |
| 画面の列やペインが初期状態と違う | 個人設定がブラウザに残っている。「列…」の初期化、またはサイトデータの削除 |
