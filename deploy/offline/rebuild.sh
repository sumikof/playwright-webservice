#!/usr/bin/env bash
# 閉域で、持ち込んだソースと取得物だけからイメージを作り直す。外部へは接続しない
#   deploy/offline/rebuild.sh <持ち込んだ一式のディレクトリ> <作るイメージの名前>
# 環境変数: NODE_IMAGE(社内のベースイメージ。省略時は一式に含まれるもの)
set -euo pipefail
bundle=$(cd "${1:?一式のディレクトリを指定してください}" && pwd) image=${2:?イメージの名前を指定してください}
(cd "$bundle" && sha256sum --quiet -c SHA256SUMS)
version=$(sed -n 's/^version=//p' "$bundle/VERSION")
if [ -z "${NODE_IMAGE:-}" ]; then docker load -q -i "$bundle/images/node-base.tar.gz" >/dev/null; NODE_IMAGE=pws-base/node:24; fi
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/src" "$work/npm"
tar xzf "$bundle/source/source.tar.gz" -C "$work/src" --strip-components 1
tar xzf "$bundle/source/npm-cache.tar.gz" -C "$work/npm"
docker build --provenance=false --network none --build-context npmcache="$work/npm" --build-arg NODE_IMAGE="$NODE_IMAGE" --build-arg NPM_FLAGS=--offline --build-arg VERSION="$version" -t "$image" "$work/src"
