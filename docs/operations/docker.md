# Docker で本番を動かす手順

1台の Linux サーバーで、Docker だけで本番を動かす。OpenShift で動かす場合は [deployment.md](deployment.md)。

**確認の状況**: 設置、HTTPS、通信先の制限、異常終了からの回復、バックアップ、復元、更新、前の版に戻すこと、証明書の入れ替えは、`deploy/docker/test.sh` で、実物の playwright-api との接続から実行・判定・証跡までは `deploy/docker/test-engine.sh` で、実際に動かして確かめ、CI でも毎回行う。**本番のサーバー、社内の証明書、AD、IdP では確かめていない。** 用意できたら[確認表](real-environment-check.md)で確かめる。

## 構成

```text
利用者 ──HTTPS──▶ proxy ──▶ web ──┬──▶ db（本システム自身の PostgreSQL）
                            worker ─┘
                             │
                             └──▶ playwright-api ──▶ 対象システム（画面・DB）
```

- ホストのポートに出すのは `proxy`（443 と、443 へ転送する 80）だけ。DBもアプリも公開しない。
- `web` と `worker` は、外へ出られないネットワークにだけつながる。届くのは、本システムのDBと、同じサーバーの playwright-api だけ。**対象システムのDBへは、通信そのものができない。** 業務データの確認は、全て playwright-api の照会を通す。
- どのコンテナも root では動かず、中身を書き換えられない。

## 必要なもの

| 項目 | 内容 |
|---|---|
| サーバー | Linux（x86-64）。4コア・メモリ16GBを目安にする。playwright-api を同じサーバーで動かすと、ブラウザーの分がさらに必要 |
| Docker | Docker Engine と docker compose 2.30 以上。サーバーの起動時に Docker が動き出すよう設定する（`systemctl enable docker`） |
| ほか | `openssl`、利用者が開くホスト名、社内の証明書（PEM） |
| ディスク | DBと証跡、そのバックアップ。証跡の量は、1日の実行件数 × 画像と Trace の大きさ × 14日で見積もる |

操作する人には、Docker を使う権限が要る。この権限は、サーバーの管理者とほぼ同じ強さを持つ。

## 1. 一式を受け取る

外部へ接続できる場所で `deploy/offline/export.sh 1.0.0 ../pws-1.0.0` を実行し、できたディレクトリをサーバーへ運ぶ。以下の操作は、外部へ接続しない。

リポジトリから直接使うときは、`docker build -t pws:1.0.0 .` で作り、次の手順の前に `export PWS_IMAGE=pws:1.0.0` とする。

## 2. 設置する

```bash
deploy/docker/pws.sh install /opt/pws https://pws.example.internal
```

`/opt/pws` に、設定と秘密ができる。以後は `/opt/pws/pws.sh` を使う。引数なしで実行すると、使い方が出る。

| 場所 | 内容 |
|---|---|
| `pws.env` | 設定。項目の説明は中に書いてある |
| `secret/` | DBのパスワード、暗号鍵、証明書の秘密鍵。自動で作られる |
| `secret/app.env` | AD・IdP を使うときの秘密も、ここに書く |
| `ca/ca.crt` | 社内の認証局（PEM）。使うときだけ、中身を置き換える |
| `engines/` | playwright-api の設定 |
| `backup/` | バックアップ。`BACKUP_DIR` で別のディスクに変える |

**`secret/app.env` の `SECRET_KEYS` を、バックアップとは別の場所に控える。** 失うと、画面で登録した秘密値を全て入れ直すことになる。

社内の証明書を入れる。入れるまでは、試すための自己署名の証明書で動き、ブラウザーが警告を出す。

```bash
./pws.sh tls server.crt server.key
```

中間の認証局がある場合は、`server.crt` にサーバー、中間の順でつなげる。

## 3. 起動する

```bash
./pws.sh start
```

DBの用意、表の移行、起動までを行い、正常になるまで待つ。設定を変えたときも、同じコマンドで反映する。最初の管理者を作る。

```bash
./pws.sh admin yamada
```

## 4. playwright-api をつなぐ

対象システムごとに1つ動かす。イメージは playwright-api の手順で作り、サーバーに入れておく。初回は設定のひな形ができるので、対象システムのURLなどを書き、もう一度実行する。

```bash
./pws.sh engine playwright-api
```

画面の「環境・設定」で、接続先に `http://playwright-api:3000` と書く。2つ目からは別の名前で作り、`pws.env` の `ENGINE_ALLOWED_HOSTS` に `名前:3000` を加える。

playwright-api には認証がない。このため、ホストのポートへは出さず、本システムからだけ届くネットワークに置く。対象システムのDBの接続情報は、playwright-api の設定（`engines/名前.env`）だけに書く。

## 5. AD・IdP・別のサーバーの playwright-api を使うとき

`pws.env` に接続先を書き、`ALLOW_OUTSIDE=yes` にして `./pws.sh start` を実行する。本システムのコンテナから外へ出られるようになるため、**サーバーか社内のファイアウォールで、宛先を必要なものだけに絞る**。対象システムのDBへの通信は許さない。設定の意味は [security.md](../design/security.md) にある。

## 6. 毎日のバックアップ

cron に登録する。終わった後に `status` を実行し、異常があれば知らせる。

```text
17 2 * * * /opt/pws/pws.sh backup >> /var/log/pws-backup.log 2>&1
*/10 * * * * /opt/pws/pws.sh status > /tmp/pws-status.txt 2>&1 || <社内の通知の方法>
```

- DBは毎回全部、証跡は新しいものだけを取る。利用者は使い続けられる。
- `BACKUP_KEEP_DAYS`（既定14日）を過ぎたものを消す。新しい3つは、日数を過ぎても残す。
- サーバーごと失うことに備え、`BACKUP_DIR` を別の機械へ複写する。`pws.env` と `secret/` も、DBとは別の場所に控える。
- 失う可能性があるのは、最後のバックアップの後の分（毎日なら最大1日）。それより短くするには、1日に何度か取る。

`status` は、停止しているもの、証明書の期限（14日前）、バックアップの遅れ（26時間）、ディスクの使用率（85%）を調べ、異常があれば終了コードが1になる。

## 7. 復元

```bash
./pws.sh restore backup/pws-20270102-021700.dump
```

利用者の画面を止め、今のDBを別の名前で残し、バックアップの時点に戻し、証跡をそろえ、[復元の後始末](backup-restore.md)まで行う。途中で失敗したら、元のDBに戻す。後始末が終わるまでは、`start`・`update`・`rollback` を拒む（`.restoring` がある間）。**起動はしない。** 表示された手順に従って確かめてから `./pws.sh start` を実行する。

別のサーバーへ移すときは、同じ版を `install` し、控えておいた `pws.env`・`secret/`・`ca/`・`engines/` で置き換えてから、同じ手順で復元する。

## 8. 更新

新しい一式から実行する。バックアップを取り、版を入れ替え、起動を確かめる。利用者が使えない時間は、通常1分以内。動いている実行は失われず、起動した後に続く。

```bash
deploy/docker/pws.sh update /opt/pws
```

新しい版に問題があるときは、前の版に戻す。DBの移行は元に戻らない（[考え方](deployment.md)の7章）。

```bash
./pws.sh rollback
```

## 9. 困ったとき

| 状態 | 確かめること |
|---|---|
| 画面に「ただいま利用できません」 | `./pws.sh status`、`./pws.sh logs web`。停止中か、起動の途中 |
| 実行が「順番待ち」のまま | `./pws.sh logs worker`、`./pws.sh engine 名前`、接続先の同時実行数 |
| 接続先に「ホストが許可されていません」 | `pws.env` の `ENGINE_ALLOWED_HOSTS` |
| 利用者の画面の「問い合わせ番号」 | `./pws.sh logs web` の `requestId` と同じ |
| 「DBのディスクに空きがないため、保存できませんでした」 | DBのディスク。空きを作れば、再起動しなくても戻る。証跡の保存先が満杯のときは、空きができるまで最長24時間、取り込みを待つ |
| ディスクが足りない | 証跡の保持期間（新しいプロジェクトは14日）、`BACKUP_KEEP_DAYS`、確認の終わった `pws_before_…` のDB |
| 管理者がログインできない | `./pws.sh admin ログイン名` で、パスワードを再設定する |

## 制限

- 1台で動かすため、そのサーバーが止まると全体が止まる。止まらないことが必要なら OpenShift を使う。
- コンテナが異常終了すれば、自動で起動し直す。動いたまま応答しなくなった場合は起動し直さない。`status` で見つけ、`./pws.sh start` で直らなければ `stop` してから `start` する。
- 画面と API は、2つのコンテナ（`WEB_REPLICAS`）で受け持つ。片方が異常終了しても、もう片方で使い続けられる。保存の途中で終了したときは、proxy がもう片方へ送り直すことがある。先の保存が済んでいれば「他の利用者が先に変更しました」と出るが、二重には保存しない。
