-- 大量データでの確かめに使う。画面試験用のDB(e2e-server.ts が作る pws_e2e)を、次の量まで増やす
--   仕様10・ケース100,000・試行300,000・工程600,000・検証結果600,000・証跡の記録300,000・監査500,000
--   psql <pws_e2e> -v ON_ERROR_STOP=1 -f deploy/test/scale.sql
-- 参照の確認と追記専用のトリガーは有効なまま入れる
\timing on
set synchronous_commit = off;
create temp table src as select s.*, m.user_id, (select id from environment e where e.project_id = s.project_id limit 1) as env_id, (select id from system_endpoint e where e.project_id = s.project_id limit 1) as endpoint_id
  from test_spec s join project_member m on m.project_id = s.project_id where s.code = 'IT-ORD-01' order by m.user_id limit 1;
create temp table new_spec as select gen_random_uuid() as id, g from generate_series(1, 9) g;
insert into test_spec (id, project_id, kind, code, name, content_hash) select n.id, src.project_id, src.kind, 'SCALE-' || n.g, '大量データ ' || n.g, src.content_hash from new_spec n, src;
insert into spec_column select n.id, c.key, c.title, c.role, c.type, c.required, c.sensitive, c.constraints, c.position from new_spec n, src join spec_column c on c.spec_id = src.id;
insert into test_case (project_id, spec_id, code, name, "values", note, content_hash, position)
  select c.project_id, n.id, c.code, c.name, c."values", c.note, c.content_hash, c.position from new_spec n, src join test_case c on c.spec_id = src.id and c.deleted_at is null;
create temp table target as select c.id, c.project_id, c.spec_id, c.content_hash, c."values", row_number() over (order by c.spec_id, c.position) - 1 as n from test_case c where c.project_id = (select project_id from src) and c.deleted_at is null and (c.spec_id = (select id from src) or c.spec_id in (select id from new_spec));
analyze target;
insert into asset_revision (project_id, asset_type, asset_id, revision, content_hash, content) select s.project_id, 'spec', s.id, 1000, s.content_hash, '{"columns": [], "steps": []}' from test_spec s where s.id = (select id from src) or s.id in (select id from new_spec);
insert into asset_revision (project_id, asset_type, asset_id, revision, content_hash, content) select project_id, 'case', id, 1000, content_hash, jsonb_build_object('values', "values") from target;
insert into execution (project_id, case_id, environment_id, first_verdict, latest_verdict, attempt_count, first_judged_at) select project_id, id, (select env_id from src), 'PASS', case when n % 20 = 0 then 'FAIL' else 'PASS' end::verdict, 3, now() - interval '200 days' from target;
-- 1,000件ずつの実行を、1年に散らす
create temp table new_batch as select gen_random_uuid() as id, b, a, now() - make_interval(hours => (b * 3 + a) * 29) as at from generate_series(0, 99) b, generate_series(1, 3) a;
insert into run_batch (id, project_id, environment_id, requested_by, idempotency_key, created_at) select b.id, src.project_id, src.env_id, src.user_id, 'scale-' || b.b || '-' || b.a, b.at from new_batch b, src;
create temp table new_attempt as
  select gen_random_uuid() as id, gen_random_uuid() as s1, gen_random_uuid() as s2, t.project_id, e.id as execution_id, b.a, b.id as batch_id, b.at, sr.id as sr, cr.id as cr, case when b.a = 3 and t.n % 20 = 0 then 'FAIL' else 'PASS' end::verdict as verdict, t."values"
  from target t join new_batch b on b.b = t.n / 1000 join execution e on e.case_id = t.id and e.plan_item_id is null join asset_revision sr on sr.asset_type = 'spec' and sr.asset_id = t.spec_id and sr.revision = 1000 join asset_revision cr on cr.asset_type = 'case' and cr.asset_id = t.id and cr.revision = 1000;
insert into execution_attempt (id, project_id, execution_id, attempt_no, requested_by, spec_revision_id, case_revision_id, status, verdict, started_at, finished_at, created_at, batch_id)
  select a.id, a.project_id, a.execution_id, a.a, src.user_id, a.sr, a.cr, 'COMPLETED', a.verdict, a.at, a.at + interval '20 seconds', a.at, a.batch_id from new_attempt a, src;
insert into step_execution (id, project_id, attempt_id, step_path, kind, endpoint_id, status, side_effect, verdict, input, output, started_at, finished_at)
  select s.id, a.project_id, a.id, s.path, 'operation', src.endpoint_id, 'COMPLETED', s.effect::side_effect, a.verdict, a."values", jsonb_build_object('status', 'OK', 'orderId', a.id, 'message', repeat('登録しました。', 10)), a.at, a.at + interval '10 seconds'
  from new_attempt a cross join lateral (values (a.s1, 'order', 'write'), (a.s2, 'db', 'read')) s(id, path, effect), src;
insert into assertion_result (step_execution_id, name, rule, expected, actual, verdict, reason, engine_version) select s, '数量', '{"op": "eq"}', '{"k": "number", "v": "3"}', '{"k": "number", "v": "3"}', a.verdict, '期待値と実測値を比べた', 1 from new_attempt a cross join lateral (values (a.s1), (a.s2)) x(s);
insert into artifact (project_id, step_execution_id, kind, name, status, status_reason, content_type, size_bytes, created_at) select a.project_id, a.s1, 'screenshot', 'result.png', 'expired', '保持期間（14日）を過ぎたため削除しました', 'image/png', 200000, a.at from new_attempt a;
insert into audit_log (at, project_id, actor_id, channel, action, target_type, target_id, outcome, detail) select now() - make_interval(secs => g * 60), src.project_id, src.user_id, 'web', 'run.start', 'batch', gen_random_uuid(), 'success', '{"cases": 100}' from generate_series(1, 500000) g, src;
\timing off
analyze;
select pg_size_pretty(pg_database_size(current_database())) as "DBの大きさ";
