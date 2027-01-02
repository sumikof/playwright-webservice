#!/usr/bin/env bash
# 本番の構成で、実物の playwright-api を動かし、画面と同じ API から実行を最後まで行う
#   deploy/docker/test-engine.sh <本システムのイメージ> <playwright-api のイメージ> <playwright-api のソースの場所>
# 対象システムの代わりに、playwright-api に付属するデモ業務アプリとデモDBを使う
# KEEP=yes なら、確かめた後も止めずに残す
set -euo pipefail
image=${1:?イメージを指定してください} engine=${2:?playwright-api のイメージを指定してください} source=$(cd "${3:?playwright-api の場所を指定してください}" && pwd)
here=$(cd "$(dirname "$0")" && pwd) work=$(mktemp -d)
export PWS_PROJECT=${PROJECT:-pws-engine-$$} PWS_HTTP_PORT=${HTTP_PORT:-18081} PWS_IMAGE=$image
p=$PWS_PROJECT site=${SITE:-$work/site} base=https://localhost:${HTTPS_PORT:-18444} api=$p-engine-demo
cleanup() {
  [ "${ok:-}" ] || { docker ps -a --filter "name=$p"; docker logs "$p-worker-1" 2>&1 | tail -30 || true; docker logs "$api-api-1" 2>&1 | tail -30 || true; }
  if [ "${ok:-}" ] && [ "${KEEP:-}" = yes ]; then echo "残しました: $site（$base）"; return; fi
  docker rm -f "$p-target" >/dev/null 2>&1 || true
  for x in "$api" "$p"; do docker ps -aq --filter "label=com.docker.compose.project=$x" | xargs -r docker rm -fv >/dev/null; done
  docker volume rm "${p}_db" "${p}_artifacts" "${p}_tls" "${api}_runs" >/dev/null 2>&1 || true
  docker network rm "${api}_target" "${p}_public" "${p}_front" "${p}_data" "$p-engines" >/dev/null 2>&1 || true
  rm -rf "${work:?}"
}
trap cleanup EXIT

"$here/pws.sh" install "$site" "$base" >/dev/null
cd "$site"
sed -i 's/^ENGINE_ALLOWED_HOSTS=.*/ENGINE_ALLOWED_HOSTS=demo:3000/' pws.env
./pws.sh engine demo >/dev/null
printf 'ENGINE_IMAGE=%s\nBASE_URL=http://target:4321\nMAX_CONCURRENCY=2\nDB_DIALECT=sqlite\nDB_SQLITE_FILE=/app/runs/demo.sqlite\n' "$engine" > engines/demo.env
# デモDBは、起動の前に置く
docker volume create --label "com.docker.compose.project=$api" --label com.docker.compose.volume=runs "${api}_runs" >/dev/null
docker run -i --rm --network none -u 1001:0 -v "${api}_runs:/app/runs" --entrypoint node "$engine" --input-type=module -e "
  import { DatabaseSync } from 'node:sqlite'; import { readFileSync } from 'node:fs'
  new DatabaseSync('/app/runs/demo.sqlite').exec(readFileSync(0, 'utf8'))" < "$source/fixtures/demo-db/seed.sql"
./pws.sh engine demo up
# 対象システムは、playwright-api だけがつながるネットワークに置く
docker run -d --name "$p-target" --network "${api}_target" --network-alias target -u 1001:0 -e PORT=4321 -v "$source/fixtures:/app/fixtures:ro" --entrypoint node "$engine" --import tsx fixtures/demo-app/server.ts >/dev/null
./pws.sh start
echo 'docker test password' | ./pws.sh admin admin
NODE_EXTRA_CA_CERTS=$site/secret/tls/server.crt node "$here/test-engine.mjs" "$base" "$p"
ok=1
