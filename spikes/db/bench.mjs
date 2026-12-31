// ケース表のサーバー側検索・並べ替え・保存を実データ量で計測する。apps/server のマイグレーション適用済みDBを使う
import { randomUUID } from 'node:crypto'
import pg from 'pg'
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect()
const q = async (t, v) => (await db.query(t, v)).rows
const [p] = await q(`insert into project(code,name) values($1,'bench') returning id`, [randomUUID()])
const [u] = await q(`insert into app_user(display_name) values('bench') returning id`)
const [e] = await q(`insert into environment(project_id,name) values($1,'e') returning id`, [p.id])
const [b] = await q(`insert into run_batch(project_id,environment_id,requested_by,idempotency_key) values($1,$2,$3,'k') returning id`, [p.id, e.id, u.id])
const specs = await q(`insert into test_spec(project_id,kind,code,name) select $1,'integration','S'||i,'仕様'||i from generate_series(1,10) i returning id`, [p.id])
for (const s of specs) await q(`insert into test_case(project_id,spec_id,code,name,position,values)
  select $1,$2,'Q'||lpad(i::text,5,'0'),'数量パターン'||i,i,(select jsonb_object_agg('c'||k, jsonb_build_object('k','text','v','値'||(i*k))) || jsonb_build_object('qty',jsonb_build_object('k','number','v',(i*7919%1000)::text)) from generate_series(1,39) k)
  from generate_series(1,10000) i`, [p.id, s.id])
await q(`insert into execution(project_id,batch_id,case_id,environment_id,latest_verdict,first_verdict,created_at)
  select $1,$2,c.id,$3,(array['PASS','PASS','PASS','FAIL','ERROR'])[1+(c.position::int+r)%5]::verdict,'PASS',now()-make_interval(hours=>r) from test_case c, generate_series(1,5) r where c.project_id=$1`, [p.id, b.id, e.id])
await q('analyze')
const spec = specs[4].id
const latest = `left join lateral (select latest_verdict,first_verdict from execution x where x.case_id=c.id order by x.created_at desc limit 1) x on true`
const base = `from test_case c ${latest} where c.spec_id=$1 and c.deleted_at is null`
const cases = {
  '先頭200行（最新結果つき）': [`select c.*,x.* ${base} order by c.position limit 200`],
  '9,800行目から200行（位置指定）': [`select c.*,x.* ${base} and c.position>9800 order by c.position limit 200`],
  '9,800行目から200行（OFFSET）': [`select c.*,x.* ${base} order by c.position offset 9800 limit 200`],
  '全10,000行のIDと最新結果': [`select c.id,x.latest_verdict ${base} order by c.position`],
  '可変列（数値）で並べ替え 200行': [`select c.*,x.* ${base} order by (c.values->'qty'->>'v')::numeric, c.position limit 200`],
  '全列の部分一致検索': [`select c.*,x.* ${base} and (c.code ilike '%値9999%' or c.name ilike '%値9999%' or c.values::text ilike '%値9999%') order by c.position limit 200`],
  '最新結果FAILで絞込＋件数': [`select count(*) ${base} and x.latest_verdict='FAIL'`],
  '全10,000行・全40列': [`select c.id,c.code,c.name,c.values ${base} order by c.position`],
}
const median = (a) => a.sort((x, y) => x - y)[a.length >> 1]
const time = async (f) => { const r = []; for (let i = 0; i < 7; i++) { const t = performance.now(); await f(); r.push(performance.now() - t) } return median(r).toFixed(1) }
for (const [n, [sql]] of Object.entries(cases)) console.log(`${await time(() => q(sql, [spec]))} ms  ${n}`)
const ids = await q('select id,version,values from test_case where spec_id=$1 order by position limit 100', [spec])
let ver = 1
console.log(await time(async () => {
  const rows = JSON.stringify(ids.map((r) => ({ id: r.id, ver, vals: r.values })))
  await q('begin'); const r = await db.query(`update test_case c set values=r.vals,version=version+1,updated_at=now() from jsonb_to_recordset($1::jsonb) r(id uuid,ver int,vals jsonb) where c.id=r.id and c.version=r.ver`, [rows]); if (r.rowCount !== 100) throw new Error('conflict'); await q('commit'); ver++
}), 'ms  100行の一括保存（版の照合つき）')
console.log(await q(`select pg_size_pretty(pg_total_relation_size('test_case')) as test_case_100k, pg_size_pretty(pg_total_relation_size('execution')) as execution_500k`))
await db.end()
