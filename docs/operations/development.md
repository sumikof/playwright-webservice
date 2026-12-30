# 開発環境の構築と運用手順

現在の対象は**開発環境だけ**。OpenShift への配備、バックアップと復元、監視の手順は Phase 4 で追加する。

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

## 起動

```bash
npm run dev:web
```

画面プロトタイプは http://localhost:5173 で開く。**模擬データだけで動き、サーバーもDBも使わない。**

```bash
npm run build -w @pws/shared && npm run dev:server
```

`http://localhost:8080/readyz` が 200 になれば、DB接続とマイグレーションは正常。

```bash
npm run dev:worker
```

Worker は起動と停止だけで、処理は登録されていない（Phase 1）。

## 検査

| コマンド | 内容 | 必要なもの |
|---|---|---|
| `npm run check` | 静的検査・型・ビルド・単体・DB結合 | PostgreSQL |
| `npm test` | 単体試験 | なし |
| `npm run test:db` | 実DBでの制約試験。専用DBを作り、終了時に消す | PostgreSQL（DB作成権限） |
| `npm run test:e2e` | 画面試験。先に `npm run build` が必要 | Chromium |

Chromium は `npx playwright install chromium` で入れる。導入済みのものを使う場合は `PW_CHROMIUM` に実行ファイルのパスを指定する。DBの接続先を変える場合は `DATABASE_URL` を指定する。

## スキーマの変更

1. `apps/server/src/db/schema` を編集する。
2. `npm run db:generate` でマイグレーションを作り、SQLを読んで確認する。適用済みのファイルは書き換えない。
3. `npm run db:doc` で表の一覧を更新する。
4. `npm run test:db`。

生成物の更新漏れは CI で検出する。

## ブランチ

| ブランチ | 用途 |
|---|---|
| `main` | 正式版と初期設計。全Phaseの承認まで実装を入れない |
| `test` | 統合。Phaseごとに、試験・レビュー・利用者の確認の後に統合 |
| `develop/phase-N` | 各Phaseの開発。`test` から作る |

`playwright-api` の変更は、そのリポジトリの Issue と PR で扱う。

## 困ったとき

| 症状 | 確認すること |
|---|---|
| `/readyz` が 503 | DBの起動、`DATABASE_URL`、`npm run db:migrate` |
| `Cannot find module '@pws/shared'` | `npm run build -w @pws/shared` |
| 画面試験でブラウザが見つからない | `npx playwright install chromium` または `PW_CHROMIUM` |
| 画面の列やペインが初期状態と違う | 個人設定がブラウザに残っている。「列…」の初期化、またはサイトデータの削除 |
