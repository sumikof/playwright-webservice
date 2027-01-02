# 技術実証

ライブラリ選定と方式確認のための使い捨てコード。**製品には含めない**（ワークスペース・ビルド・CIの対象外）。結果と判断は [ADR](../docs/adr/README.md) を参照。

計測環境: Linux コンテナ（クラウド）、Node.js 22、PostgreSQL 16、Chromium（ヘッドレス）。数値は同じ環境での比較用で、実環境の性能を示すものではない。

> **専用の空のDBを使うこと。** `queue` は `pgboss` と `graphile_worker` のスキーマを削除して作り直す。`durable` と `db` は試験データを残す。

共通の準備: `npm ci`、`npm run build`、`DATABASE_URL` に専用DB。`PW_CHROMIUM` は Chromium の実行ファイル。

| ディレクトリ | 確認内容 | 実行 |
|---|---|---|
| `grid` | 4種のグリッドの描画・貼り付け・日本語入力 | `npm ci && npm run build && npm run preview`、別の端末で `npm run bench`。結果は `results.json` |
| `queue` | pg-boss と Graphile Worker | `npm ci && npm run bench` |
| `db` | ケース100,000件の検索・保存 | `npm run db:migrate` の後、`node spikes/db/bench.mjs` |
| `durable` | 応答消失、Worker・API の強制終了からの回復 | 下記 |
| `auth` | AD互換サーバーとOIDCでの利用者の対応付け | 下記 |
| `excel` | Excel ライブラリと自作の比較（値の区別、速さ、不審なファイル） | `npm ci && npm start` |
| `mcp` | 2インスタンスへ振り分けるMCP | `npm ci && node verify.mjs` |

## durable

実際の playwright-api と、そのデモ画面を使う。

1. `playwright-api` を別に複製し `npm ci`。デモ画面（`fixtures`）を 4321 番で起動する。
2. ルートで `npm run db:migrate`。
3. `spikes/durable` で、次の環境変数を付けて `node verify.mjs`。
   - `PLAYWRIGHT_API_DIR`: 複製した場所
   - `SPIKE_DIR`: 作業用の空ディレクトリ。`$SPIKE_DIR/pwb` に playwright-api の版に合う Chromium を `PLAYWRIGHT_BROWSERS_PATH` で入れておく
   - `DATABASE_URL`

## auth

1. Samba 4 を AD DC として構成する。領域 `corp.example`、LDAPS 用に私設CAの証明書を設定する。
2. 利用者 `tanaka`（パスワード `User-Passw0rd1`、メール `tanaka@corp.example`）と、グループ `qa-designers` ⊂ `qa-all` を作り、`tanaka` を `qa-designers` に入れる。
3. `npm ci` の後、`LDAP_CA`（CA証明書のパス）と `DATABASE_URL` を付けて `node verify.mjs`。OIDC の発行者は同じプロセスで起動する。

パスワードと client_secret は実証専用の架空の値である。
