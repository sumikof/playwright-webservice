import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import * as asset from '../src/db/schema/asset.js'
import * as environment from '../src/db/schema/environment.js'
import * as execution from '../src/db/schema/execution.js'
import * as identity from '../src/db/schema/identity.js'
import * as platform from '../src/db/schema/platform.js'

// スキーマ定義から表の一覧を作る。手書きの表と実装のずれを防ぐため、docs/design/database-tables.md は直接編集しない
const domains: [string, object][] = [
  ['利用者・権限', identity], ['環境・操作目録', environment], ['テスト資産・計画', asset], ['実行・結果', execution], ['共通基盤', platform],
]
const isTable = (v: unknown): v is PgTable => typeof v === 'object' && v !== null && Symbol.for('drizzle:Name') in v

const out = ['# DBテーブル定義（自動生成）', '', '`npm run db:doc` で `apps/server/src/db/schema` から生成する。**直接編集しない。** 設計意図は [database.md](database.md) を参照。', '']
for (const [title, module] of domains) {
  const tables = Object.values(module).filter(isTable).map((t) => getTableConfig(t))
  out.push(`## ${title}`, '', '```mermaid', 'erDiagram')
  const edges = new Set<string>()
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      const r = fk.reference()
      const names = r.columns.map((c) => c.name)
      const label = names.filter((n) => n !== 'project_id' && n !== 'spec_id').join('_') || names.join('_')
      const optional = r.columns.some((c) => !c.notNull)
      edges.add(`  ${getTableConfig(r.foreignTable).name} ${optional ? '|o' : '||'}--o{ ${t.name} : ${label}`)
    }
  }
  out.push(...[...edges].sort(), '```', '')
  for (const t of tables) {
    const pk = new Set([...t.columns.filter((c) => c.primary), ...t.primaryKeys.flatMap((p) => p.columns)].map((c) => c.name))
    const fks = new Map<string, string[]>()
    for (const fk of t.foreignKeys) {
      const r = fk.reference()
      const target = getTableConfig(r.foreignTable).name
      for (const c of r.columns) if (r.columns.length === 1 || c.name !== 'project_id') fks.set(c.name, [...(fks.get(c.name) ?? []), target])
    }
    out.push(`### ${t.name}`, '', '| 列 | 型 | 必須 | キー・参照 |', '|---|---|---|---|')
    for (const c of t.columns) {
      const key = [pk.has(c.name) ? 'PK' : '', c.isUnique ? 'UNIQUE' : '', ...(fks.get(c.name) ?? []).map((n) => `→ ${n}`)].filter(Boolean).join(' ')
      out.push(`| ${c.name} | ${c.getSQLType()}${c.enumValues?.length ? `（${c.enumValues.join(' / ')}）` : ''} | ${c.notNull ? '○' : ''} | ${key} |`)
    }
    const uniques = [
      ...t.uniqueConstraints.map((u) => u.columns.map((c) => c.name).join(', ')),
      ...t.indexes.filter((i) => i.config.unique).map((i) => `${i.config.columns.map((c) => ('name' in c ? c.name : '式')).join(', ')}（条件付き）`),
    ]
    out.push('')
    if (uniques.length) out.push(`一意: ${uniques.map((u) => `\`${u}\``).join('、')}`, '')
    if (t.checks.length) out.push(`検査制約: ${t.checks.map((c) => `\`${c.name}\``).join('、')}`, '')
  }
}
const file = fileURLToPath(new URL('../../../docs/design/database-tables.md', import.meta.url))
await writeFile(file, `${out.join('\n').trimEnd()}\n`)
console.log(`wrote ${file}`)
