# バックアップと復元の手順

## 守るもの

| もの | 方法 | 失うと |
|---|---|---|
| PostgreSQL の本システムのDB | 毎日の `pg_dump`、または DB の基盤の時点復旧（PITR） | 仕様・結果・監査の全て |
| 証跡の PVC | StorageClass のスナップショット、またはファイルの複写 | 画像と Trace。結果と判定は残る |
| `SECRET_KEYS`（Secret `pws-secret`） | DBのバックアップとは別の場所に保管する | 画面で登録した秘密値を読めなくなる |
| 配備の定義 | Git | 作り直し |

DBを先に、証跡を後に取る。証跡が後なら、DBに記録のあるファイルが欠けない。記録のない余分なファイルは、復元の後の照合で消せる。

## バックアップ

`pws_owner` で取る。全てのスキーマ（`public`、`drizzle`、`pgboss`）を含める。

```bash
pg_dump -U pws_owner -d pws -Fc -f pws-$(date +%Y%m%d%H%M).dump
```

目標（RPO・RTO）は利用者と決めていない（[E-06](../open-issues.md)）。毎日の `pg_dump` だけなら、最大で1日分を失う。それでは足りない場合は PITR を使う。

## 復元

**復元したDBは、バックアップの後に外部へ送った操作を知らない。** そのまま動かすと、登録済みのデータをもう一度登録するおそれがある。次の順を守る。

1. Web と Worker を止める。Worker が動いたまま復元しない。

   ```bash
   oc -n pws scale deployment/pws-web deployment/pws-worker --replicas 0
   ```

2. 新しい空のDBを作り、`deploy/sql/roles.sql` の権限を付けて、戻す（利用者が残っていれば `create role` の行は除く）。元のDBは、確認が終わるまで残す。

   ```bash
   pg_restore -U pws_owner -d pws_restored --exit-on-error --single-transaction pws-202701010300.dump
   ```

   ```bash
   psql -v ON_ERROR_STOP=1 -U pws_owner -d pws_restored -f deploy/sql/after-migrate.sql
   ```

3. 証跡の PVC を戻す。Secret の `DATABASE_URL` を、戻したDBに向ける。

4. **アプリを起動する前に**、後始末を行う。Web と同じイメージ・Secret・ConfigMap・PVC を付けた一時的な Pod で実行する。

   ```bash
   node apps/server/dist/recover.js restored
   ```

   - 終わっていない実行を、全て中断する。人が再開するまで、更新操作を送らない。
   - 全員のログインを無効にする。バックアップの後に無効にした人のログインも、戻っているため。
   - 有効な APIトークンを一覧に出す。**バックアップの後に失効したトークンは、有効に戻っている。** 監査の記録も戻っているため、自動では分からない。心当たりのないものは失効する。

5. バックアップより新しい版のアプリを使うときは、ここで移行の Job を実行する。

6. 証跡の記録とファイルを照合する。まず数だけを見て、問題がなければ直す。

   ```bash
   node apps/server/dist/recover.js artifacts
   ```

   ```bash
   node apps/server/dist/recover.js artifacts --fix
   ```

   直すと、ファイルのない記録は「取得できない」と表示し、記録のないファイルは消す。1日以内のファイルは、保存の途中かもしれないため触らない。

7. Web と Worker を起動する。

8. バックアップの後に行った利用者の無効化、所属や役割の変更を、もう一度行う。

9. 各プロジェクトの実行者が、「中断中」の実行を1件ずつ確かめる。
   - 業務画面で登録の有無を見る。登録されていなければ「再開」する。登録済みなら「取消」し、必要なら新しく実行する。
   - 復元した時点で送信中だった工程は、「結果確認が必要」になる。いつもの結果確認と同じように、登録の有無を答える。
   - バックアップの後に始めた実行は、記録そのものが残っていない。playwright-api 側の実行の記録と、業務画面で確かめる。

## 練習

`deploy/smoke.sh` は、バックアップ、別のDBへの復元、後始末、起動までを、小さなDBで毎回確かめる。本番と同じ量での所要時間は測っていない。配備した後に、実際の環境で1回行い、かかった時間を記録する。
