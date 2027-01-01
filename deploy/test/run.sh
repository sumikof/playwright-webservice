#!/usr/bin/env bash
# 配備の定義を、kind の Kubernetes へ実際に適用して確かめる。イメージ pws:test を先に作っておく
#   deploy/test/run.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
kind create cluster --name pws-test --wait 120s
k() { kubectl --context kind-pws-test "$@"; }
finish() {
  code=$?
  if [ $code != 0 ]; then k get pods -A -o wide; k -n pws get events --sort-by .lastTimestamp | tail -30; for d in web worker; do k -n pws logs "deployment/pws-$d" --tail 30 || true; done; fi
  kind delete cluster --name pws-test
  exit $code
}
trap finish EXIT
kind load docker-image pws:test --name pws-test
k apply -f "$here/databases.yaml"
k -n pws-db wait --for condition=Ready pod/db --timeout 90s
k -n target wait --for condition=Ready pod/db --timeout 90s
sql() { k -n pws-db exec -i db -- psql -q -v ON_ERROR_STOP=1 -U "$1" -d pws; }
sql postgres < "$here/../sql/roles.sql"
k -n pws create secret generic pws-migrate-secret --from-literal=DATABASE_URL=postgres://pws_owner@db.pws-db/pws
k -n pws create secret generic pws-secret --from-literal=DATABASE_URL=postgres://pws_app@db.pws-db/pws --from-literal=SECRET_KEYS="k1:$(openssl rand -base64 32)"

# 手順のとおり、移行を終えてから、アプリを配備する
k apply -k "$here/migrate"
k -n pws wait --for condition=Complete job/pws-migrate --timeout 120s
sql pws_owner < "$here/../sql/after-migrate.sql"
k apply -k "$here"
k -n pws rollout status deployment/pws-web --timeout 150s
k -n pws rollout status deployment/pws-worker --timeout 150s
for n in $(seq 30); do k -n pws logs deployment/pws-worker | grep -q 'worker started' && break; sleep 1; done
k -n pws logs deployment/pws-worker | grep -q 'worker started'
echo '配備: OK'

in_web() { k -n pws exec -i deployment/pws-web -- node --input-type=module -; }
in_web <<'JS'
import { strict as assert } from 'node:assert'
import { connect } from 'node:net'
import { unlink, writeFile } from 'node:fs/promises'
const reach = (host, port) => new Promise((ok) => { const s = connect({ host, port, timeout: 4000 }); const end = (v) => { s.destroy(); ok(v) }; s.on('connect', () => end(true)).on('timeout', () => end(false)).on('error', () => end(false)) })
assert.equal(process.getuid(), 1000730000)
await writeFile('/var/lib/pws/artifacts/probe', 'x'); await unlink('/var/lib/pws/artifacts/probe')
assert.equal(await reach('db.pws-db', 5432), true, '本システムのDBへ接続できること')
assert.equal(await reach('db.target', 5432), false, '対象システムのDBへ接続できないこと')
assert.equal(await reach('1.1.1.1', 443), false, '許していない外部へ接続できないこと')
JS
echo '通信先の制限: OK'
# 許していない Pod からは、画面へも直接つながらない
if k -n target exec db -- wget -q -T 4 -O /dev/null http://pws-web.pws:8080/healthz; then echo 'ほかの名前空間から、直接つながってしまう'; exit 1; fi
echo '受ける通信の制限: OK'
# Service から届き、入れ替えができる
k -n pws port-forward service/pws-web 18080:8080 >/dev/null & sleep 2
curl -fsS http://localhost:18080/readyz; echo
k -n pws rollout restart deployment/pws-web deployment/pws-worker
k -n pws rollout status deployment/pws-web --timeout 150s
k -n pws rollout status deployment/pws-worker --timeout 150s
echo '入れ替え: OK'
# 復元の後始末を、Web と Worker を止めたまま、同じ設定と通信先の制限で実行できる
k -n pws scale deployment/pws-web deployment/pws-worker --replicas 0
k -n pws wait --for delete pod -l app.kubernetes.io/part-of=pws --timeout 90s
KUBECTL='kubectl --context kind-pws-test' "$here/../recover.sh" pws restored | tee /dev/stderr | grep -q '終わっていない実行を中断しました: 0 件'
KUBECTL='kubectl --context kind-pws-test' "$here/../recover.sh" pws artifacts | grep -q 'そろっている証跡: 0 個'
if KUBECTL='kubectl --context kind-pws-test' "$here/../recover.sh" pws unknown; then echo '失敗を成功として返している'; exit 1; fi
k -n pws scale deployment/pws-web deployment/pws-worker --replicas 2
k -n pws rollout status deployment/pws-web --timeout 150s
echo '復元の後始末: OK'
