# Phase 5 完了報告（総合検証）

- 日付: 2027-01-02 / ブランチ: `develop/phase-5` / 状態: 完了。利用者の承認を受け、`test` と `main` に統合

## 1. 実施内容

| 内容 | 結果 |
|---|---|
| Docker での本番構成 | 1台のサーバーで、設置・起動・バックアップ・復元・更新・前の版へ戻す操作を、1つのコマンドで行える。閉域へ持ち込める |
| 証跡を残す日数 | 新しいプロジェクトの既定を14日にした |
| 大量データ・同時利用 | ケース10万件・実行30万件・30人同時で、性能目標をすべて達成 |
| 障害と復元 | 停止、ディスクの満杯、復元の失敗で、二重送信もデータの消失も起きないことを確認 |
| 使いやすさ | 全画面の読み上げ・配色の検査と修正、キーボードだけでの操作 |
| 環境の状態を画面操作で知る | 業務日付とバッチの状態を、DB照会のほかに、参照だけの画面操作でも調べられる（F07。統合の判断の後に追加） |
| 手引き | [担当者・設計者・管理者](../manual/README.md) |
| 独立レビュー | 指摘13件のうち12件を修正、1件を文書に記載。状態の取得の追加分は、別のレビューの指摘14件を修正 |

**できないこと**: 確定要求のうち3つは、playwright-api の改修が要るため実装していない（8章）。

## 2. 作成・変更したファイル

| 場所 | 内容 |
|---|---|
| `deploy/docker` | 本番の構成、操作用の `pws.sh`、試験 |
| `deploy/test/scale.sql`、`e2e/perf*.ts` | 大量データと同時利用の計測 |
| `apps/server` | 計画の同時実行数、通知の制限と保持、満杯のときの動作、後から機密にした列の扱い、画面操作による状態の取得、DBの変更（0015・0016） |
| `apps/web` | 読み上げ、配色、キーボード操作、一覧の更新の誤り |
| `docs/manual`、`docs/operations` | 手引き、Docker の手順、[実環境での確認表](../operations/real-environment-check.md) |

## 3. 技術選定

Docker Compose、`postgres:16-alpine`、`nginx-unprivileged` を使う。製品の実行時の依存は増やしていない。開発用に `@axe-core/playwright`（MPL-2.0）を加えた。

## 4. 詳細設計で決めたこと

- ホストに出すのは HTTPS の入口だけ。アプリは外へ出られず、**対象システムのDBには通信が届かない**。
- 復元した後は、後始末が終わるまで起動させない。
- 証跡の保存先が満杯でも、結果は残す。画像は最長24時間、空きを待つ。
- 後から「機密」にした列は、過去の結果でも伏せる。
- DBの移行は、1つ前の版が動き続けられるものに限る。

## 5. 要求仕様との整合性

確定要求の削除・緩和はしていない。F01〜F12 のうち、実装して試験で確かめたものが5、実際の環境や製品での確認が残るものが5、一部を実装していないものが2（F03・F08）ある。項目ごとの状態は[トレーサビリティ](../traceability.md)。

## 6. 試験と性能

| 種類 | 結果 |
|---|---|
| 単体 404、DB結合 322、画面 90 | すべて成功 |
| 実物の playwright-api との契約試験 | 14項目すべて成功（CI） |
| Docker の本番構成、実物の playwright-api とのつなぎ込み | すべて成功（手元と CI） |
| 性能目標（Q-09） | 大量データで、すべて達成。結果の取り直しは 0.83秒／目標1秒で、余裕が小さい |
| 復元 | DB 1.5 GB で39秒 |

内訳は[テスト計画・検証結果](../test-plan.md)の7章。**Codex によるレビューは行っていない。**

## 7. 画面の確認方法

Docker で、本番と同じ構成を試せる。Docker 以外は要らない。設置先は、`sudo` なしで書ける場所にする。

```bash
docker build -t pws:1.0.0 .
```

```bash
PWS_IMAGE=pws:1.0.0 deploy/docker/pws.sh install "$HOME/pws" https://localhost
```

```bash
cd "$HOME/pws" && ./pws.sh start && ./pws.sh admin admin
```

https://localhost を開く。試すための証明書なので、ブラウザーが警告を出す。最初は空なので、[管理者の手引き](../manual/admin.md)の「プロジェクトを始める」から進める。

見本データ入りの画面は、[Phase 4 の報告](../phase-4/report.md)の7章の方法で開ける。

![失敗したケース](../manual/images/result.png)

![シナリオの進行状況](../manual/images/progress.png)

## 8. 未解決事項とリスク

**利用者が決めたこと（2027-01-02）**

| # | 決定 |
|---|---|
| [Q-17](../open-issues.md) | 画面操作による状態の取得だけを先に実装する（実装済み）。playwright-api の改修が要る3つ（応答が消えた操作の自動照合、実行ログの保存、画像・Trace を取る条件の指定）は、いまは対応しない |
| `main` への統合 | 今の内容で統合する。実物での確認は、環境が用意できてから行う |
| [Q-10](../open-issues.md) | リポジトリは公開のまま、利用の許諾は付けない。社内の情報を入れない |
| [E-06](../open-issues.md) | 失ってよいデータは最大1日分 |

**リスク**

- **実際の業務システム、AD、IdP、Excel、IME、本番のサーバーでは、一度も動かしていない。** 本番の業務に使う前に、[確認表](../operations/real-environment-check.md)を行う。
- 実際の担当者が使った結果がない。操作の分かりにくさは、使って初めて見つかる。
- Docker の構成は1台なので、サーバーが止まると全体が止まる。

## 9. 次の計画

1. 環境が用意できたら、確認表を上から行い、見つかった問題を直す。
2. playwright-api の改修は、課題と対応内容を Issue に書いた（[Issue 9](https://github.com/sumikof/playwright-api/issues/9)・[Issue 10](https://github.com/sumikof/playwright-api/issues/10)・[Issue 11](https://github.com/sumikof/playwright-api/issues/11)・[Issue 12](https://github.com/sumikof/playwright-api/issues/12)・[Issue 13](https://github.com/sumikof/playwright-api/issues/13)）。進めるときは、設計の承認から始める。

## 10. ブランチ

| ブランチ | 状態 |
|---|---|
| `main` | Phase 5 まで統合 |
| `test` | 同上 |
| `develop/phase-5` | Phase 5 の成果。プッシュ済み |

PR は作成していない。`playwright-api` のコードは変更していない。
