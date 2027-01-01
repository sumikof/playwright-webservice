#!/usr/bin/env bash
# 作ったイメージを、OpenShift と同じ制約(任意のUID、読み取り専用、権限なし)で、外部へ出られないネットワークの中で動かして確かめる
#   deploy/smoke.sh <イメージ> [PostgreSQLのイメージ]
set -euo pipefail
image=$1 pg=${2:-postgres:16-alpine}
here=$(cd "$(dirname "$0")" && pwd) id=pws-smoke-$$
cleanup() {
  [ "${ok:-}" ] || for c in web worker; do echo "--- $c"; docker logs "$id-$c" 2>&1 | tail -30 || true; done
  docker rm -f "$id-db" "$id-web" "$id-worker" >/dev/null 2>&1 || true
  docker volume rm "$id-data" >/dev/null 2>&1 || true
  docker network rm "$id" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create --internal "$id" >/dev/null
docker volume create "$id-data" >/dev/null
docker run -d --name "$id-db" --network "$id" --network-alias db -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=pws "$pg" >/dev/null
for _ in $(seq 60); do docker exec "$id-db" pg_isready -q -h 127.0.0.1 -U postgres -d pws && break; sleep 1; done
sql() { docker exec -i "$id-db" psql -q -v ON_ERROR_STOP=1 -U "$1" -d pws; }
sql postgres < "$here/sql/roles.sql"

uid=1000730000
run=(--network "$id" --user "$uid:0" --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges)
env=(-e DATABASE_URL=postgres://pws_app@db/pws -e SECRET_KEYS=smoke:c21va2UtdGVzdC1vbmx5LXNlY3JldC1rZXktMzJieXQ= -e ARTIFACT_DIR=/data -e WORKER_HEALTH_PORT=8081 -v "$id-data:/data")
docker run --rm --user 0 -v "$id-data:/data" --entrypoint chmod "$image" 770 /data
# Worker は、移行が終わるまで待つ
docker run -d --name "$id-worker" "${run[@]}" "${env[@]}" "$image" node apps/server/dist/worker.js >/dev/null
docker run -d --name "$id-web" "${run[@]}" "${env[@]}" "$image" >/dev/null
for _ in 1 2; do docker run --rm "${run[@]}" -e DATABASE_URL=postgres://pws_owner@db/pws "$image" node apps/server/dist/migrate.js; done
sql pws_owner < "$here/sql/after-migrate.sql"
echo 'smoke test password' | docker run --rm -i "${run[@]}" "${env[@]}" "$image" node apps/server/dist/admin.js admin

docker exec -i "$id-web" node --input-type=module - <<'JS'
import { strict as assert } from 'node:assert'
import { access, constants, writeFile, unlink } from 'node:fs/promises'
const base = 'http://localhost:8080'
const until = async (name, f) => { for (let n = 0; n < 60; n++) { if (await f().catch(() => false)) return; await new Promise((r) => setTimeout(r, 500)) } throw new Error(`${name} が時間内に成り立たない`) }
await until('readyz', async () => (await fetch(`${base}/readyz`)).ok)
const html = await (await fetch(base)).text()
assert.match(html, /<div id="root">/)
assert.ok((await fetch(base + html.match(/src="([^"]+\.js)"/)[1])).ok, '画面のファイル')
assert.ok((await fetch(`${base}/trace/index.html`)).ok, 'Trace の表示ツール')
const json = { 'content-type': 'application/json', origin: base }
const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ loginName: 'admin', password: 'smoke test password', method: 'local' }) })
assert.equal(login.status, 204, await login.text())
const cookie = login.headers.get('set-cookie').split(';')[0]
const { csrfToken } = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()
const created = await fetch(`${base}/api/v1/projects`, { method: 'POST', headers: { ...json, cookie, 'x-csrf-token': csrfToken }, body: JSON.stringify({ code: 'SMOKE', name: '配備の確認', joinAsAdmin: true }) })
assert.equal(created.status, 200, await created.text())
assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401)
await writeFile('/data/probe', 'x'); await unlink('/data/probe')
await assert.rejects(access('/app', constants.W_OK), '/app に書き込めてはいけない')
await assert.rejects(fetch('https://registry.npmjs.org/', { signal: AbortSignal.timeout(3000) }), '外部へ出られてはいけない')
console.log('Web: OK（UID', process.getuid(), '）')
JS
docker exec -i "$id-worker" node --input-type=module -e "if (!(await fetch('http://localhost:8081/')).ok) process.exit(1)"
for _ in $(seq 30); do docker logs "$id-worker" 2>&1 | grep -q 'worker started' && break; sleep 1; done
docker logs "$id-worker" 2>&1 | grep -q 'worker started'
if docker logs "$id-worker" 2>&1 | grep -q '"level":\(50\|"error"\)'; then echo 'Worker がエラーを記録した'; exit 1; fi
echo 'Worker: OK'
# アプリの利用者は、監査を書き換えられず、表の定義も変えられない
for q in 'update audit_log set action = action' 'delete from audit_log' 'create table x()' 'drop table app_user'; do
  if echo "$q;" | sql pws_app 2>/dev/null; then echo "アプリの利用者でできてしまう: $q"; exit 1; fi
done
echo 'DBの権限: OK'
docker run --rm "${run[@]}" "${env[@]}" "$image" node apps/server/dist/recover.js artifacts
docker stop -t 30 "$id-web" "$id-worker" >/dev/null
for c in web worker; do [ "$(docker inspect -f '{{.State.ExitCode}}' "$id-$c")" = 0 ] || { echo "$c が正常に終わらない"; exit 1; }; done
echo '停止: OK'

# 手順書のとおりに、バックアップから別のDBへ戻して起動する
docker exec "$id-db" sh -c 'pg_dump -U pws_owner -d pws -Fc -f /tmp/pws.dump && createdb -U postgres pws_restored'
restored() { docker exec -i "$id-db" psql -qAt -v ON_ERROR_STOP=1 -U "$1" -d pws_restored; }
sed '/^create role/d' "$here/sql/roles.sql" | restored postgres >/dev/null
docker exec "$id-db" pg_restore -U pws_owner -d pws_restored --exit-on-error --single-transaction /tmp/pws.dump
restored pws_owner < "$here/sql/after-migrate.sql"
env+=(-e DATABASE_URL=postgres://pws_app@db/pws_restored)
docker run --rm "${run[@]}" "${env[@]}" "$image" node apps/server/dist/recover.js restored
docker rm "$id-web" >/dev/null
docker run -d --name "$id-web" "${run[@]}" "${env[@]}" "$image" >/dev/null
for _ in $(seq 30); do docker exec "$id-web" node -e "fetch('http://localhost:8080/readyz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" && up=1 && break; sleep 1; done
[ "${up:-}" ] && [ "$(echo "select code from project" | restored pws_app)" = SMOKE ] && [ "$(echo 'select count(*) from user_session' | restored pws_app)" = 0 ]
echo '復元: OK'
ok=1
