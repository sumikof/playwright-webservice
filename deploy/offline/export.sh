#!/usr/bin/env bash
# 外部へ接続できる場所で、閉域へ持ち込む一式を作る
#   deploy/offline/export.sh <版> <出力先の空のディレクトリ>
# 環境変数: DOCKER_BUILD_ARGS(--secret など docker build へ渡す引数)、FOR_DOCKER(no なら、Docker だけで動かすための PostgreSQL と nginx を含めない)
set -euo pipefail
version=${1:?版を指定してください} out=${2:?出力先を指定してください}
root=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$out"; out=$(cd "$out" && pwd)
[ -z "$(ls -A "$out")" ] || { echo "出力先が空ではありません: $out" >&2; exit 1; }
cd "$root"
[ -z "$(git status --porcelain)" ] || { echo '未コミットの変更があります。版と中身を一致させるため、コミットしてから実行してください' >&2; exit 1; }
commit=$(git rev-parse HEAD) image=playwright-webservice:$version
node_image=$(sed -n 's/^ARG NODE_IMAGE=//p' Dockerfile)
read -ra args <<<"${DOCKER_BUILD_ARGS:-}"

mkdir "$out/images" "$out/source" "$out/sbom"
git archive --format=tar.gz --prefix="playwright-webservice-$version/" -o "$out/source/source.tar.gz" HEAD
# 閉域でソースから作り直すための、npm の取得物。ほかの作業のキャッシュを混ぜない
cache=$(mktemp -d) work=$(mktemp -d)
trap 'rm -rf "$cache" "$work"' EXIT
tar xzf "$out/source/source.tar.gz" -C "$work" --strip-components 1
(cd "$work" && npm ci --ignore-scripts --cache "$cache" --no-audit --no-fund >/dev/null)
(cd "$work" && npm sbom --sbom-format cyclonedx --omit dev > "$out/sbom/runtime.cdx.json" && npm sbom --sbom-format cyclonedx > "$out/sbom/all.cdx.json")
tar czf "$out/source/npm-cache.tar.gz" -C "$cache" _cacache
# 実行用のイメージ
docker build --provenance=false "${args[@]}" --build-arg VERSION="$version" --label org.opencontainers.image.revision="$commit" -t "$image" "$work"
docker save "$image" | gzip > "$out/images/playwright-webservice.tar.gz"
# 作り直しに使うベースイメージ。ダイジェストは持ち運べないため、名前を付けて保存する
docker pull -q "$node_image" >/dev/null
docker tag "$node_image" pws-base/node:24
docker save pws-base/node:24 | gzip > "$out/images/node-base.tar.gz"
if [ "${FOR_DOCKER:-yes}" = yes ]; then
  for pair in postgres=postgres:16-alpine proxy=nginxinc/nginx-unprivileged:1.28-alpine; do
    docker pull -q "${pair#*=}" >/dev/null; docker save "${pair#*=}" | gzip > "$out/images/${pair%%=*}.tar.gz"
  done
fi
cp -r deploy "$out/deploy"
mkdir "$out/docs"; cp -r docs/operations docs/manual "$out/docs/"; mkdir "$out/docs/design"; cp docs/design/security.md "$out/docs/design/"
cat > "$out/VERSION" <<V
version=$version
commit=$commit
image=$image
node_image=$node_image
V
(cd "$out" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
echo "できました: $out（$(du -sh "$out" | cut -f1)）"
