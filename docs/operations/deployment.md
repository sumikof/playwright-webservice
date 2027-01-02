# 配備の手順（OpenShift・閉域）

イメージは1つ。起動するコマンドで、Web、Worker、DBの移行を分ける。定義は [deploy](../../deploy) にある。

**確認の状況**: 任意のUID・読み取り専用・権限なし・外部通信なしでの起動、DBの権限の分離、復元は、コンテナで確かめた（`deploy/smoke.sh`）。Kubernetes への適用と通信先の制限は、CI の kind で確かめる（`deploy/test/run.sh`）。**実際の OpenShift、社内 Registry、GitLab では確かめていない。** Route と `.gitlab-ci.yml` は定義の検査だけである（[未解決事項](../open-issues.md)）。

## 1. 持ち込む一式を作る（外部へ接続できる場所）

```bash
deploy/offline/export.sh 1.0.0 ../pws-1.0.0
```

| 中身 | 用途 |
|---|---|
| `images/playwright-webservice.tar.gz` | 実行用のイメージ |
| `images/node-base.tar.gz`、`source/` | 閉域でソースから作り直すための、ベースイメージ・ソース・npm の取得物 |
| `sbom/` | 部品の一覧（CycloneDX）。`runtime` は本番に入るもの、`all` は開発用も含む。npm の部品だけで、ベースイメージの OS の部品は含まない |
| `deploy/`、手順書、`VERSION`、`SHA256SUMS` | 配備の定義、版、改ざんの検査 |

npm の取得物は、作った場所と同じ種類の機械（Linux・CPU）向け。別の種類で作り直すときは、その機械で作る。

## 2. 閉域で受け取る

```bash
cd pws-1.0.0 && sha256sum -c SHA256SUMS
```

```bash
docker load -i images/playwright-webservice.tar.gz
```

社内 Registry の名前を付けて `docker push` する。社内で決まったベースイメージを使う場合や、ソースから作る決まりの場合は、外部へ接続せずに作り直せる。

```bash
NODE_IMAGE=registry.example.internal/base/nodejs-24 deploy/offline/rebuild.sh . registry.example.internal/pws/playwright-webservice:1.0.0
```

ベースイメージは glibc のもの（Debian、UBI など）にする。Alpine は使えない。

## 3. DBを用意する（初回）

PostgreSQL 16。**本システムが接続するDBは、本システム自身のDBだけ。** 対象システムのDBの接続情報は、どこにも設定しない。業務データの確認は、全て playwright-api の照会を通す。

表を作る利用者 `pws_owner` と、アプリが使う利用者 `pws_app` を分ける。DBの管理者が実行する。

```bash
psql -v ON_ERROR_STOP=1 -d pws -f deploy/sql/roles.sql
```

パスワードは `\password pws_owner`、`\password pws_app` で設定する。

## 4. 秘密を登録する（初回）

```bash
oc -n pws create secret generic pws-migrate-secret --from-literal=DATABASE_URL='postgres://pws_owner:…@db.example/pws?sslmode=verify-full'
```

```bash
oc -n pws create secret generic pws-secret --from-env-file=pws-secret.env
```

`pws-secret.env` は登録した後に消す。中身は次のとおり。

| 名前 | 内容 |
|---|---|
| `DATABASE_URL` | `pws_app` の接続文字列 |
| `SECRET_KEYS` | 画面で登録する秘密値の暗号鍵。`k1:$(openssl rand -base64 32)` の形。**DBとは別に保管する。失うと、登録した秘密値を全て入れ直すことになる** |
| `LDAP_BIND_DN`、`LDAP_BIND_PASSWORD` | 検索用の利用者を使うときだけ |
| `OIDC_CLIENT_SECRET` | OIDC を使うときだけ |

社内の認証局を使う場合は登録する。LDAPS、OIDC、playwright-api、DB（`sslmode=verify-full`）への接続で使う。

```bash
oc -n pws create configmap pws-ca --from-file=ca.crt
```

## 5. 環境ごとの設定を作る（初回）

`deploy/overlays/example` を複写し、名前空間、イメージ、`PUBLIC_URL`、`ENGINE_ALLOWED_HOSTS`、Route のホスト名、通信先（`egress.yaml`）を書き換える。通信先は、書いたものだけが許される。

証跡の保存先は、Web と Worker の別々の Pod から読み書きするため RWX が必要。RWX がない環境では、`components` に `../../components/rwo-single-node` を加えると、全ての Pod を1つのノードに集めて RWO で動く。そのノードが止まると全体が止まる。

移行の Job も同じように、名前空間とイメージを指定した overlay を `deploy/migrate` から作る。

認証の設定の意味は [security.md](../design/security.md) にある。`OIDC_ISSUER` は、IdP が返す `iss` と1文字も違わないように書く。

## 6. 配備と更新

更新の前に[バックアップ](backup-restore.md)を取る。**移行を終えてから、アプリを入れ替える。**

```bash
oc -n pws delete job pws-migrate --ignore-not-found
```

```bash
oc apply -k deploy/overlays/<環境>-migrate && oc -n pws wait --for condition=Complete job/pws-migrate --timeout 30m
```

`pws_owner` で、監査ログを追記だけにする。何度実行してもよい。

```bash
psql -v ON_ERROR_STOP=1 -d pws -f deploy/sql/after-migrate.sql
```

```bash
oc apply -k deploy/overlays/<環境> && oc -n pws rollout status deployment/pws-web && oc -n pws rollout status deployment/pws-worker
```

アプリが先に起動しても、移行が終わるまで待つ。Worker を入れ替えても、外部で動いている実行は失われない。新しい Worker が結果の照会を続ける。

最初の管理者を作る（初回だけ）。

```bash
read -rsp 'password: ' P && printf '%s' "$P" | oc -n pws exec -i deployment/pws-web -- node apps/server/dist/admin.js admin; unset P
```

## 7. 元の版へ戻す

前の版のイメージに変えて `oc apply` する。**DBの移行は元に戻らない。** Phase 4 の版は、Phase 5 の移行をした後のDBでも動くことを、試験77件で確かめた。 各版の移行は、1つ前の版のアプリが動き続けられるものに限る。それができない移行を含む版では、リリースの説明に書き、戻すときはバックアップから復元する。

## 8. 見張るもの

| 見るもの | 意味 |
|---|---|
| `/readyz` | DBに接続でき、移行が終わっている。Route と Service の宛先の判定に使う |
| `/healthz`（Web は 8080、Worker は 8081） | プロセスの応答。DBが止まっても再起動しない |
| ログ（標準出力、JSON） | `level` 50 以上はエラー。`requestId` は、画面に出る「問い合わせ番号」と同じ。秘密値と業務データは出さない |
| PVC の使用量 | 「環境・設定」の「証跡の保持期間」を決めると、期限を過ぎた画像と Trace を1時間ごとに消す。新しいプロジェクトの既定は14日 |
| PostgreSQL の使用量 | 監査ログと結果は消さない。満杯になると保存だけが断られ、空きができれば戻る |

## 9. 制限

- 通信の暗号化は Route で終わる。Route から Pod までは平文で、NetworkPolicy で他からの接続を拒む。
- 接続元ごとの回数の制限は、Route の注釈で行う。本システム自身は、ログインの失敗だけを数える。
- 同じIPアドレスから多くの人が使う構成（社内プロキシなど）では、Route の上限を実際の利用に合わせて上げる。
