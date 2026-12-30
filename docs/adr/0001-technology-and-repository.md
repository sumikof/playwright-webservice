# ADR-0001: 技術の版とリポジトリ構成

- 状態: 採用 / 2026-12-30

## 決定

npm workspaces の1リポジトリとし、`packages/shared`（画面とサーバーで共用する型と純粋関数）、`apps/server`（Web/API/MCP と Worker）、`apps/web`（React）に分ける。実証コードは `spikes/` に置き、ワークスペースとビルドの対象にしない。

すべての直接依存は版を完全固定し、`package-lock.json` を使う。

| 用途 | 採用 | ライセンス |
|---|---|---|
| 実行環境 | Node.js 24（22.18以上で動作） | MIT |
| 言語 | TypeScript 6.0.3 | Apache-2.0 |
| 画面 | React 19.3.1、Vite 8.4.6 | MIT |
| サーバー | Hono 5.0.7、@hono/zod-openapi 1.7.3、Zod 4.6.7 | MIT |
| DB | PostgreSQL 16以上、Drizzle ORM 0.45.4、pg 8.23.1 | PostgreSQL / Apache-2.0 / MIT |
| キュー | pg-boss 12.43.0 | MIT |
| 試験 | Vitest 5.1.2、Playwright 1.66.1 | MIT / Apache-2.0 |

## 理由

- **Node 24**: 既存 playwright-api の標準に合わせる。より新しい LTS の26への更新は、両方を同時に行う。
- **TypeScript 6**: 静的検査の typescript-eslint が7系に未対応のため。
- **Tailwind・shadcn/ui・React Router・TanStack Query・React Hook Form・ECharts は入れていない。** 候補として挙がっていたが、プロトタイプでは不要だった。必要になった Phase で個別に判断する。

## 影響・残る課題

- `npm audit` に moderate が4件ある。開発時だけ使う drizzle-kit が古い esbuild に依存するためで、配布物には含まれない。
- Excel入出力の候補 ExcelJS は長く更新されていない。Phase 3 の最初に代替と比較する。
