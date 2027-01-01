#!/usr/bin/env bash
# 復元の後始末を、Web と同じイメージ・設定・証跡の保存先・通信先の制限で、1回だけ実行する。Web を止めていても使える
#   deploy/recover.sh <名前空間> restored
#   deploy/recover.sh <名前空間> artifacts [--fix [--force]]
# 環境変数: KUBECTL(既定は oc)
set -euo pipefail
ns=${1:?名前空間を指定してください}; shift
[ $# -gt 0 ] || { echo 'restored か artifacts を指定してください' >&2; exit 2; }
read -ra kubectl <<<"${KUBECTL:-oc}"
k() { "${kubectl[@]}" -n "$ns" "$@"; }
command=$(printf ',"%s"' "$@")
name=pws-recover-$(date +%s)
work=$(mktemp -d)
keep=
trap '[ -n "$keep" ] || k delete pod "$name" --ignore-not-found --wait=false >/dev/null; rm -rf "$work"' EXIT
# ラベルは Web と同じにし、同じ通信先の制限を受けさせる。readinessProbe を残すため、利用者の要求は届かない
printf '{"apiVersion":"v1","kind":"Pod","metadata":{"name":"%s","labels":%s},"spec":%s}' "$name" \
  "$(k get deployment pws-web -o jsonpath='{.spec.template.metadata.labels}')" "$(k get deployment pws-web -o jsonpath='{.spec.template.spec}')" > "$work/pod.json"
k patch --local -f "$work/pod.json" --type strategic -o json \
  -p '{"spec":{"restartPolicy":"Never","containers":[{"name":"web","command":["node","apps/server/dist/recover.js"'"$command"'],"livenessProbe":null,"startupProbe":null,"lifecycle":null}]}}' > "$work/run.json"
k create -f "$work/run.json" >/dev/null
phase=
for _ in $(seq 1800); do
  phase=$(k get pod "$name" -o jsonpath='{.status.phase}')
  case $phase in Succeeded | Failed) break ;; esac
  sleep 2
done
case $phase in
  Succeeded | Failed) ;;
  *) keep=1; echo "1時間たっても終わりません。止めずに残しています。終わったら logs で結果を見て、消してください: pod/$name" >&2; exit 1 ;;
esac
k logs "$name"
[ "$phase" = Succeeded ]
