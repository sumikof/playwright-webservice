-- 最初に1回、DBの管理者が実行する。表を作る利用者(pws_owner)と、アプリが使う利用者(pws_app)を分け、
-- アプリからは表の定義を変えられないようにする。パスワードは \password で別に設定する
--   psql -v ON_ERROR_STOP=1 -d <本システムのDB> -f roles.sql
create role pws_owner login;
create role pws_app login;
select format('grant connect, create on database %I to pws_owner', current_database()) \gexec
select format('grant connect on database %I to pws_app', current_database()) \gexec
grant create, usage on schema public to pws_owner;
grant usage on schema public to pws_app;
alter default privileges for role pws_owner grant usage on schemas to pws_app;
alter default privileges for role pws_owner grant select, insert, update, delete on tables to pws_app;
alter default privileges for role pws_owner grant usage, select on sequences to pws_app;
alter default privileges for role pws_owner grant execute on functions to pws_app;
