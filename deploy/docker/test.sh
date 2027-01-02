#!/usr/bin/env bash
# 手順書のとおりに、設置から復元までを実際に行って確かめる
#   deploy/docker/test.sh <イメージ>
set -euo pipefail
image=${1:?イメージを指定してください}
here=$(cd "$(dirname "$0")" && pwd) work=$(mktemp -d)
export PWS_PROJECT=pws-test-$$ PWS_HTTP_PORT=${HTTP_PORT:-18080} PWS_IMAGE=$image
port=${HTTPS_PORT:-18443} site=$work/site base=https://localhost:${HTTPS_PORT:-18443}
p=$PWS_PROJECT
cleanup() {
  [ "${ok:-}" ] || { docker ps -a --filter "name=$p"; for c in db roles migrate seal web worker proxy; do echo "--- $c"; docker logs "$p-$c-1" 2>&1 | tail -20 || true; done; }
  docker ps -aq --filter "label=com.docker.compose.project=$p" | xargs -r docker rm -fv >/dev/null
  docker rm -f "$p-other" >/dev/null 2>&1 || true
  docker volume rm "${p}_db" "${p}_artifacts" "${p}_tls" >/dev/null 2>&1 || true
  docker network rm "${p}_public" "${p}_front" "${p}_data" "$p-engines" "${p}_outside" >/dev/null 2>&1 || true
  docker rmi "$p:next" "$p:bad" >/dev/null 2>&1 || true
  rm -rf "${work:?}"
}
trap cleanup EXIT
say() { echo "$*: OK"; }
fail() { echo "NG: $*" >&2; exit 1; }
req() { curl -sS --noproxy '*' --cacert "$site/secret/tls/server.crt" -b "$work/jar" -c "$work/jar" "$@"; }
status() { req -o /dev/null -w '%{http_code}' "$@"; }
sql() { docker exec "$p-db-1" psql -qAt -U postgres -d pws -c "$1"; }
in_worker() { docker exec -i "$p-worker-1" node --input-type=module -; }
login() {
  rm -f "$work/jar"
  [ "$(status -H 'content-type: application/json' -H "origin: $base" -d '{"loginName":"admin","password":"docker test password","method":"local"}' "$base/api/v1/auth/login")" = 204 ] || fail 'ログインできない'
  csrf=$(req "$base/api/v1/me" | sed 's/.*"csrfToken":"\([^"]*\)".*/\1/')
}
create() { [ "$(status -H 'content-type: application/json' -H "origin: $base" -H "x-csrf-token: $csrf" -d "{\"code\":\"$1\",\"name\":\"確認\",\"joinAsAdmin\":true}" "$base/api/v1/projects")" = 200 ] || fail "プロジェクトを作れない: $1"; }
projects() { sql "select string_agg(code, ',' order by code) from project"; }

"$here/pws.sh" install "$site" "$base" >/dev/null
cd "$site"
if "$here/pws.sh" install "$site" "$base" >/dev/null 2>&1; then fail '2回目の設置で上書きしてしまう'; fi
[ "$(stat -c %a secret secret/app.env secret/db.env secret/tls/server.key | sort -u | tr '\n' ' ')" = '600 700 ' ] || fail '秘密のファイルの権限'
./pws.sh start
echo 'docker test password' | ./pws.sh admin admin
login; create FIRST
say '設置・起動・ログイン'

[ "$(curl -s --noproxy '*' -o /dev/null -w '%{http_code} %{redirect_url}' "http://localhost:$PWS_HTTP_PORT/x?y=1")" = "308 $base/x?y=1" ] || fail 'http からの転送'
req "$base/" > "$work/body"
req -D "$work/head" -o /dev/null --compressed "$base$(sed -n 's/.*src="\([^"]*\.js\)".*/\1/p' "$work/body")"; grep -qi '^strict-transport-security' "$work/head"; grep -qi '^content-encoding: gzip' "$work/head"; grep -q 'id="root"' "$work/body"
[ "$(status "$base/trace/index.html")" = 200 ]
# 進捗の通知は、ためずにすぐ届く
id=$(sql "select id from project where code = 'FIRST'")
{ req -N -m 3 "$base/api/v1/projects/$id/events" || true; } > "$work/events"; [ -s "$work/events" ] || fail '進捗の通知がためられる'
say 'HTTPS の入口'

ports=$(docker ps --filter "label=com.docker.compose.project=$p" --format '{{.Names}} {{.Ports}}' | grep -- '->' | cut -d' ' -f1)
[ "$ports" = "$p-proxy-1" ] || fail "proxy のほかに、公開しているものがある: $ports"
for c in web worker proxy db; do
  [ "$(docker exec "$p-$c-1" id -u)" != 0 ] || fail "$c が root で動いている"
  if docker exec "$p-$c-1" touch /probe 2>/dev/null; then fail "$c の中を書き換えられる"; fi
done
# ほかのネットワークにある、対象システムのDBに見立てたもの
docker run -d --name "$p-other" -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine >/dev/null
for _ in $(seq 30); do docker exec "$p-other" pg_isready -q -h 127.0.0.1 && break; sleep 1; done
other=$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$p-other")
in_worker <<J
import { connect } from 'node:net'
const reach = (host, port) => new Promise((ok) => { const s = connect({ host, port, timeout: 3000 }); const end = (v) => { s.destroy(); ok(v) }; s.on('connect', () => end(true)).on('timeout', () => end(false)).on('error', () => end(false)) })
if (!await reach('db', 5432)) throw new Error('本システムのDBへ接続できない')
if (await reach('$other', 5432)) throw new Error('対象システムのDBへ接続できてしまう')
if (await reach('1.1.1.1', 443)) throw new Error('外部へ接続できてしまう')
J
for q in 'update audit_log set action = action' 'delete from audit_log' 'create table x()'; do
  if docker exec "$p-db-1" psql -q -U pws_app -d pws -c "$q" 2>/dev/null; then fail "アプリの利用者でできてしまう: $q"; fi
done
say '権限と通信先の制限'

# Web は2つある。片方が止まっても続けて使え、止まっていることは状態で分かる
docker stop "$p-web-1" >/dev/null
for _ in $(seq 30); do
  [ "$(status "$base/readyz")" = 200 ] || fail '片方の Web が止まると使えない'
  [ "$(status -H 'content-type: application/json' -H "origin: $base" -d '{"loginName":"admin","password":"docker test password","method":"local"}' "$base/api/v1/auth/login")" = 204 ] || fail '片方の Web が止まると、送信が失敗する'
  sleep 0.2
done
if ./pws.sh status >/dev/null; then fail '片方の Web の停止を見つけられない'; fi
docker stop "$p-web-2" >/dev/null
[ "$(status "$base/")" = 503 ]; req "$base/" | grep -q 'ただいま利用できません'; req "$base/api/v1/me" | grep -q '"UNAVAILABLE"'
if ./pws.sh status >/dev/null; then fail '停止を見つけられない'; fi
docker start "$p-web-1" "$p-web-2" >/dev/null
for _ in $(seq 30); do [ "$(status "$base/readyz")" = 200 ] && break; sleep 1; done
login
# 異常終了したときは、自動で起動し直す。DBも同じ
for c in worker db; do pid=$(docker inspect -f '{{.State.Pid}}' "$p-$c-1"); kill -9 "$pid" 2>/dev/null || sudo -n kill -9 "$pid"; done
for _ in $(seq 60); do [ "$(status "$base/readyz")" = 200 ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$p-worker-1")" = healthy ] && up=1 && break; sleep 1; done
[ "${up:-}" ] || fail '異常終了から戻らない'
for c in worker db; do [ "$(docker inspect -f '{{.RestartCount}}' "$p-$c-1")" -ge 1 ] || fail "$c が異常終了していない"; done
[ "$(projects)" = FIRST ]
say '停止・異常終了からの回復'

# 証跡を1つ置いて、バックアップを取る
run=11111111-1111-4111-8111-111111111111
docker exec "$p-worker-1" sh -c "mkdir /var/lib/pws/artifacts/$run && echo evidence > /var/lib/pws/artifacts/$run/$run"
if ./pws.sh status > "$work/status"; then fail 'バックアップがないことを、正常と扱う'; fi
grep -q '最後のバックアップ: なし' "$work/status" && grep -q 'ディスクの使用率' "$work/status" || fail 'バックアップがないことを示さない'
./pws.sh backup
dump=$(ls backup/pws-*.dump); [ "$(cat "backup/artifacts/$run/$run")" = evidence ]
./pws.sh status
say 'バックアップ'

create SECOND
docker exec "$p-worker-1" rm "/var/lib/pws/artifacts/$run/$run"
echo broken > "$work/broken.dump"
if ./pws.sh restore "$work/broken.dump" --yes >/dev/null 2>&1; then fail '壊れたバックアップで続けてしまう'; fi
# 一覧は読めるが、中身が欠けているもの。元のDBに戻る
head -c $(($(stat -c %s "$dump") - 20000)) "$dump" > "$work/cut.dump"
if ./pws.sh restore "$work/cut.dump" --yes >/dev/null 2>&1; then fail '欠けたバックアップで続けてしまう'; fi
[ "$(projects)" = FIRST,SECOND ] || fail '戻せなかったときに、元のDBが残らない'
# 後始末の前に止まったときは、起動も更新も断る
touch .restoring
if ./pws.sh start >/dev/null 2>&1; then fail '復元が終わらないまま、起動できてしまう'; fi
if "$here/pws.sh" update "$site" >/dev/null 2>&1; then fail '復元が終わらないまま、更新できてしまう'; fi
./pws.sh recover restored >/dev/null; [ ! -e .restoring ] || fail '後始末をしても、起動できるようにならない'
# 証跡の複写に失敗しても、実行の中断とログインの無効は済ませている
cp system/mirror.mjs "$work/mirror.mjs"; echo 'process.exit(1)' > system/mirror.mjs
if ./pws.sh restore "$dump" --yes >"$work/failed" 2>&1; then fail '証跡の複写に失敗したのに、続けてしまう'; fi
cat "$work/mirror.mjs" > system/mirror.mjs
grep -q '全員のログインを無効にしました' "$work/failed"; grep -q '証跡の複写に失敗しました' "$work/failed"
./pws.sh restore "$dump" --yes | tee "$work/restore"
grep -q '終わっていない実行を中断しました: 0 件' "$work/restore"; grep -q '全員のログインを無効にしました: [1-9]' "$work/restore"
[ "$(docker inspect -f '{{.State.Running}}' "$p-web-1")" = false ] || fail '確かめる前に起動している'
./pws.sh start
[ "$(projects)" = FIRST ] && [ "$(docker exec "$p-web-1" cat "/var/lib/pws/artifacts/$run/$run")" = evidence ]
[ "$(status "$base/api/v1/me")" = 401 ]; login
if docker exec "$p-db-1" psql -q -U pws_app -d pws -c 'delete from audit_log' 2>/dev/null; then fail '復元の後に、監査を消せてしまう'; fi
say '復元'

# 起動できない版への更新を繰り返しても、元の版に戻せる
docker tag postgres:16-alpine "$p:bad"
for _ in 1 2; do if PWS_IMAGE=$p:bad "$here/pws.sh" update "$site" >/dev/null 2>&1; then fail '起動できない版を、起動したと扱う'; fi; done
./pws.sh rollback
[ "$(docker inspect -f '{{.Config.Image}}' "$p-web-1")" = "$image" ] && [ "$(projects)" = FIRST ] || fail '起動できない版から戻せない'
login
docker tag "$image" "$p:next"
PWS_IMAGE=$p:next "$here/pws.sh" update "$site"
[ "$(docker inspect -f '{{.Config.Image}}' "$p-web-1")" = "$p:next" ] && [ "$(ls backup/pws-*.dump | wc -l)" = 4 ] && [ "$(status "$base/api/v1/me")" = 200 ]
./pws.sh rollback
[ "$(docker inspect -f '{{.Config.Image}}' "$p-worker-1")" = "$image" ] && [ "$(projects)" = FIRST ]
say '更新と、前の版に戻すこと'

new_cert() { openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=$1" -addext "subjectAltName=DNS:$1" -keyout "$work/$1.key" -out "$work/$1.crt" 2>/dev/null; }
new_cert localhost; new_cert other.example
if ./pws.sh tls "$work/other.example.crt" "$work/other.example.key" 2>/dev/null; then fail '別のホストの証明書を受け入れる'; fi
if ./pws.sh tls "$work/localhost.crt" "$work/other.example.key" 2>/dev/null; then fail '合わない秘密鍵を受け入れる'; fi
./pws.sh tls "$work/localhost.crt" "$work/localhost.key"; sleep 1
[ "$(curl -s --noproxy '*' --cacert "$work/localhost.crt" -o /dev/null -w '%{http_code}' "$base/readyz")" = 200 ] || fail '新しい証明書になっていない'
say '証明書の入れ替え'

for _ in 1 2 3; do sleep 1; ./pws.sh backup >/dev/null; done
touch -d '40 days ago' backup/pws-*.dump; sleep 1; ./pws.sh backup >/dev/null
[ "$(ls backup/pws-*.dump | wc -l)" = 3 ] || fail '古いバックアップの整理'
say 'バックアップの整理'

./pws.sh stop
for c in web worker proxy; do [ "$(docker inspect -f '{{.State.ExitCode}}' "$p-$c-1")" = 0 ] || fail "$c が正常に終わらない"; done
say '停止'
ok=1
