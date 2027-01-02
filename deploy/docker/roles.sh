# compose.yaml の roles から使う。利用者と権限を用意し、パスワードを secret/db.env に合わせる
export PGHOST=db PGUSER=postgres PGDATABASE=pws PGPASSWORD="$POSTGRES_PASSWORD" PWS_OWNER_PASSWORD PWS_APP_PASSWORD
psql -q -v ON_ERROR_STOP=1 -f /system/roles.sql
psql -q -v ON_ERROR_STOP=1 <<'SQL'
\getenv owner PWS_OWNER_PASSWORD
\getenv app PWS_APP_PASSWORD
alter role pws_owner password :'owner';
alter role pws_app password :'app';
SQL
