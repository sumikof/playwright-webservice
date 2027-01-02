#!/usr/bin/env bash
# 本システムを Docker だけで動かす。手順は docs/operations/docker.md
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
requested=${PWS_IMAGE:-}; unset PWS_IMAGE
die() { echo "$*" >&2; exit 1; }
usage() {
  cat <<'U'
持ち込んだ一式から（<設置先> は設定と秘密を置く場所）
  deploy/docker/pws.sh install <設置先> <利用者が開くURL>   設置する
  deploy/docker/pws.sh update <設置先>                      バックアップを取ってから、新しい版に替える
設置先で
  ./pws.sh start | stop | status      起動（設定の反映にも使う）・停止・状態
  ./pws.sh admin <ログイン名>         最初の管理者を作る。パスワードの再設定にも使う
  ./pws.sh tls <証明書> <秘密鍵>      HTTPS の証明書を入れ替える
  ./pws.sh engine <名前> [up|down]    playwright-api を動かす・止める
  ./pws.sh backup                     DBと証跡のバックアップを取る
  ./pws.sh restore <dumpファイル>     バックアップの時点に戻す
  ./pws.sh recover <引数>             復元の後の照合（backup-restore.md）
  ./pws.sh rollback                   1つ前の版に戻す（DBは戻さない）
  ./pws.sh logs [名前]                記録を見る
環境変数: PWS_IMAGE（install と update で使うイメージ。省略時は、一式に含まれるもの）
U
}

command=${1:-help}; [ $# -eq 0 ] || shift
case $command in
  help | -h | --help) usage; exit ;;
  install | update) home=${1:?設置先を指定してください}; shift ;;
  *) home=$here; [ -f "$home/pws.env" ] || die '設置先の pws.sh を使ってください（はじめに install が必要です）' ;;
esac

# ---- 共通 ----
setting() { local v; v=$(sed -n "s/^$1=//p" "$home/pws.env" | tail -1); echo "${v:-${2:-}}"; }
load() {
  home=$(cd "$home" && pwd)
  # shellcheck source=/dev/null
  . "$home/system/release.env"
  # 呼び出した人の環境変数が、設定より優先されないようにする
  local name
  while read -r name; do unset "$name"; done < <(sed -n 's/^#\{0,1\}\([A-Z_]\{1,\}\)=.*/\1/p' "$home/pws.env")
  export PWS_IMAGE PROXY_IMAGE DB_IMAGE ENGINE_NETWORK="$PROJECT-engines"
  files=(-f "$home/system/compose.yaml")
  case $(setting ALLOW_OUTSIDE no) in yes) files+=(-f "$home/system/compose.outside.yaml") ;; no) ;; *) die 'ALLOW_OUTSIDE には yes か no を書いてください' ;; esac
  backup_dir=$(setting BACKUP_DIR "$home/backup")
  [[ $backup_dir == /?* ]] || die 'BACKUP_DIR には、/ から始まる場所を書いてください'
}
compose() { docker compose --progress quiet --project-directory "$home" -p "$PROJECT" --env-file "$home/pws.env" "${files[@]}" "$@"; }
sql() { compose exec -T db psql -qAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
# 同時に2つの作業をしない
lock() { exec 9> "$home/.lock"; flock -n 9 || die 'ほかの作業（バックアップ、更新など）が動いています。終わってから実行してください'; }
need_docker() {
  docker info >/dev/null 2>&1 || die 'Docker を使えません。動いているか、この利用者に権限があるかを確かめてください'
  local v; v=$(docker compose version --short 2>/dev/null) || die 'docker compose（2.30 以上）が必要です'
  v=${v#v}; [ "$(printf '%s\n' 2.30 "$v" | sort -V | head -1)" = 2.30 ] || die "docker compose 2.30 以上が必要です（今は $v）"
}
random() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }
password() { random 24 | tr '+/' '-_'; }
engine_network() { docker network inspect "$ENGINE_NETWORK" >/dev/null 2>&1 || docker network create --internal "$ENGINE_NETWORK" >/dev/null; }
# 証跡のボリュームと控えの両方を読み書きできる、1回だけのコンテナ。外へは接続しない
mirror() {
  docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add CHOWN --cap-add FOWNER --cap-add FSETID -u 0 \
    -v "$1" -v "$2" -v "$home/system/mirror.mjs:/mirror.mjs:ro" "$PWS_IMAGE" node /mirror.mjs "${@:3}"
}

images() {
  # 持ち込んだ一式なら、含まれるイメージを読み込む。リポジトリから使うときは、作ったイメージの名前を PWS_IMAGE で渡す
  local bundle f i
  bundle=$(cd "$here/../.." && pwd)
  PROXY_IMAGE=nginxinc/nginx-unprivileged:1.28-alpine DB_IMAGE=postgres:16-alpine PWS_IMAGE=$requested
  if [ -f "$bundle/VERSION" ] && [ -d "$bundle/images" ]; then
    (cd "$bundle" && sha256sum --quiet -c SHA256SUMS) || die '持ち込んだファイルが壊れています'
    for f in playwright-webservice postgres proxy; do [ ! -f "$bundle/images/$f.tar.gz" ] || docker load -q -i "$bundle/images/$f.tar.gz"; done
    PWS_IMAGE=${PWS_IMAGE:-$(sed -n 's/^image=//p' "$bundle/VERSION")}
  fi
  [ -n "$PWS_IMAGE" ] || die 'PWS_IMAGE で、使うイメージを指定してください'
  docker image inspect "$PWS_IMAGE" >/dev/null 2>&1 || die "イメージがありません: $PWS_IMAGE"
  for i in "$PROXY_IMAGE" "$DB_IMAGE"; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null || die "イメージがありません: $i"; done
}
place() {
  rm -rf "${home:?}/system.new"; mkdir "$home/system.new"
  cp "$here"/{compose.yaml,compose.outside.yaml,engine.yaml,engine.env.example,nginx.conf,unavailable.html,roles.sh,mirror.mjs,pws.sh} "$here/../sql/roles.sql" "$here/../sql/after-migrate.sql" "$home/system.new/"
  printf 'PROJECT=%q\nPWS_IMAGE=%q\nPROXY_IMAGE=%q\nDB_IMAGE=%q\n' "$PROJECT" "$PWS_IMAGE" "$PROXY_IMAGE" "$DB_IMAGE" > "$home/system.new/release.env"
  # コンテナの中の別の利用者が読む。秘密は含まない
  chmod -R u=rwX,go=rX "$home/system.new"
  if [ -d "$home/system" ]; then
    # 起動できなかった版や、同じ版のやり直しで、戻る先を失わない
    if [ -d "$home/system.previous" ] && { [ ! -f "$home/system/started" ] || [ "$(. "$home/system/release.env"; echo "$PWS_IMAGE")" = "$PWS_IMAGE" ]; }; then rm -rf "${home:?}/system"
    else rm -rf "${home:?}/system.previous"; mv "$home/system" "$home/system.previous"; fi
  fi
  mv "$home/system.new" "$home/system"
  # 動いているスクリプト自身を書き換えないよう、別に作ってから置き換える
  install -m 755 "$home/system/pws.sh" "$home/pws.sh.new"; mv "$home/pws.sh.new" "$home/pws.sh"
}
check_tls() {
  local cert=$1 key=$2 host kind=host
  openssl x509 -in "$cert" -noout 2>/dev/null || die "証明書を読めません（PEM 形式が必要です）: $cert"
  [ "$(openssl x509 -in "$cert" -noout -pubkey)" = "$(openssl pkey -in "$key" -pubout -passin pass: 2>/dev/null)" ] || die '証明書と秘密鍵の組合せが合いません（秘密鍵には、パスフレーズを付けません）'
  openssl x509 -in "$cert" -noout -checkend 0 >/dev/null || die '証明書の期限が切れています'
  host=$(setting PUBLIC_URL); host=${host#https://}; host=${host%%:*}
  [[ ! $host =~ ^[0-9.]+$ ]] || kind=ip
  openssl x509 -in "$cert" -noout "-check$kind" "$host" | grep -q 'does match' || die "証明書に $host がありません"
}
# 秘密鍵は、proxy の利用者だけが読めるボリュームに置く
send_tls() {
  tar -c -C "$home/secret/tls" server.crt server.key | docker run --rm -i --network none --read-only --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER -u 0 -v "${PROJECT}_tls:/tls" --entrypoint sh "$PROXY_IMAGE" -euc '
    umask 077; tar -x -o -C /tls; chmod 400 /tls/server.crt /tls/server.key; chown 101:101 /tls /tls/server.crt /tls/server.key'
}
healthy() {
  local ids state s
  for s in "$@"; do
    # 止まっているものも数える。1つでも正常でなければ、正常としない
    ids=$(compose ps -aq "$s" 2>/dev/null) || return 1
    [ -n "$ids" ] || return 1
    # shellcheck disable=SC2086
    state=$(docker inspect -f '{{.State.Status}} {{.State.Health.Status}}' $ids | sort -u)
    [ "$state" = 'running healthy' ] || return 1
  done
}
start() {
  restored
  engine_network
  # ボリュームを先に作り、証明書を入れてから起動する
  compose create proxy >/dev/null 2>&1 || compose create proxy
  send_tls
  # 役目を終えた移行のコンテナも、毎回動かす
  compose rm -fs roles migrate seal >/dev/null 2>&1
  if ! compose up -d --remove-orphans; then compose ps -a; compose logs --no-log-prefix --tail 30 roles migrate seal; die '起動できませんでした。上の記録を確かめてください'; fi
  # 証明書と nginx の設定だけが変わったときのため、読み直す
  compose restart proxy >/dev/null 2>&1
  for _ in $(seq 120); do
    if healthy db web worker proxy; then touch "$home/system/started"; echo "起動しました: $(setting PUBLIC_URL)"; return; fi
    sleep 1
  done
  compose ps -a; compose logs --tail 30 web worker proxy
  die '起動していますが、正常になりません。上の記録を確かめてください'
}
# 復元の後始末（実行の中断など）が済む前に起動すると、送信済みの操作をもう一度送るおそれがある
restored() { [ ! -f "$home/.restoring" ] || die '復元が終わっていません。./pws.sh recover restored を実行してください。それも失敗するときは、もう一度 restore を実行してください'; }
backup() {
  # 起動し直した直後は、整うまで待つ
  for _ in $(seq 30); do healthy db && break; sleep 1; done
  healthy db || die 'DBが動いていません'
  local keep name f
  keep=$(setting BACKUP_KEEP_DAYS 14); [[ $keep =~ ^[1-9][0-9]*$ ]] || die 'BACKUP_KEEP_DAYS には、1以上の日数を書いてください'
  name=pws-$(date +%Y%m%d-%H%M%S).dump
  (umask 077; mkdir -p "$backup_dir/artifacts")
  rm -f "${backup_dir:?}"/pws-*.part
  # DBを先に、証跡を後に取る。証跡が後なら、DBに記録のあるファイルが欠けない
  (umask 077; compose exec -T db pg_dump -U postgres -d pws -Fc > "$backup_dir/$name.part")
  compose exec -T db pg_restore --list < "$backup_dir/$name.part" >/dev/null || die 'バックアップを読み戻せません'
  mirror "${PROJECT}_artifacts:/live:ro" "$backup_dir/artifacts:/mirror" save /live /mirror "$keep"
  printf 'image=%s\n' "$PWS_IMAGE" > "$backup_dir/$name.info"
  sync "$backup_dir/$name.part"; mv "$backup_dir/$name.part" "$backup_dir/$name"
  # 日数を過ぎたものを消す。バックアップが長く止まっていても、新しい3つは残す
  find "$backup_dir" -maxdepth 1 -name 'pws-*.dump' -printf '%f\n' | sort -r | tail -n +4 | while read -r f; do
    [ -z "$(find "$backup_dir/$f" -mtime "+$keep")" ] || rm -f "${backup_dir:?}/$f" "${backup_dir:?}/$f.info"
  done
  echo "バックアップ: $backup_dir/$name（$(du -h "$backup_dir/$name" | cut -f1)）"
}
once() { compose run --rm --no-deps -T "$@" < /dev/null; }

need_docker
case $command in
  install)
    url=${1:?利用者が開くURLを指定してください}
    [[ $url =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die 'URLは https://ホスト名 の形で指定してください（末尾の / は付けない）'
    command -v openssl >/dev/null || die 'openssl が必要です'
    [ ! -e "$home/pws.env" ] || die "設置済みです: $home"
    PROJECT=${PWS_PROJECT:-pws}
    [[ $PROJECT =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die 'PWS_PROJECT には、英小文字・数字・ハイフンを使ってください'
    [ -z "$(docker volume ls -q -f "name=^${PROJECT}_db$")" ] || die "同じ名前（$PROJECT）のDBがすでにあります。別の設置先で使っていないか確かめてください"
    images
    umask 077
    mkdir -p "$home/secret/tls" "$home/engines"; home=$(cd "$home" && pwd)
    install -d -m 755 "$home/ca"; chmod 755 "$home"
    # 社内の認証局を使うときは、この中身を置き換える。空のままでもよい
    install -m 644 /dev/null "$home/ca/ca.crt"
    host=${url#https://}; port=443; [[ $host != *:* ]] || port=${host##*:}; host=${host%%:*}
    owner=$(password) app=$(password)
    printf 'POSTGRES_PASSWORD=%s\nPWS_OWNER_PASSWORD=%s\nPWS_APP_PASSWORD=%s\n' "$(password)" "$owner" "$app" > "$home/secret/db.env"
    printf 'DATABASE_URL=postgres://pws_owner:%s@db/pws\n' "$owner" > "$home/secret/migrate.env"
    cat > "$home/secret/app.env" <<S
DATABASE_URL=postgres://pws_app:$app@db/pws
# 画面で登録する秘密値の暗号鍵。DBのバックアップとは別の場所に控える。失うと、登録した秘密値を全て入れ直すことになる
SECRET_KEYS=k1:$(random 32)
# 使うものだけ、行頭の # を外して書く
#LDAP_BIND_PASSWORD=
#OIDC_CLIENT_SECRET=
S
    san=DNS:$host; [[ ! $host =~ ^[0-9.]+$ ]] || san=IP:$host
    openssl req -x509 -newkey rsa:2048 -nodes -days 90 -subj "/CN=$host" -addext "subjectAltName=$san" -keyout "$home/secret/tls/server.key" -out "$home/secret/tls/server.crt" 2>/dev/null
    place
    # 最後に作る。途中で失敗したら、もう一度 install できる
    sed -e "s#@PUBLIC_URL@#$url#" -e "s#@HTTPS_PORT@#$port#" -e "s#@HTTP_PORT@#${PWS_HTTP_PORT:-80}#" "$here/pws.env.example" > "$home/pws.env"
    cat <<M
設置しました: $home
  1. pws.env を確かめる（playwright-api、社内の認証、バックアップの場所）
  2. 社内の証明書を入れる: ./pws.sh tls <証明書> <秘密鍵>
     今は、試すための自己署名の証明書（90日）が入っていて、ブラウザーが警告を出します
  3. ./pws.sh start
  4. ./pws.sh admin <ログイン名>
  5. secret/app.env の SECRET_KEYS を、DBのバックアップとは別の場所に控える
M
    ;;
  update)
    [ -f "$home/pws.env" ] || die "設置されていません: $home"
    load; lock; restored; backup; old=$PWS_IMAGE
    images; echo "更新します: $old → $PWS_IMAGE"
    place; load
    compose stop web worker
    start ;;
  start) load; lock; start ;;
  stop) load; lock; compose stop ;;
  status)
    load; bad=
    compose ps -a --format 'table {{.Service}}\t{{.Status}}\t{{.Image}}' proxy web worker db
    healthy proxy web worker db || { echo '正常でないものがあります'; bad=1; }
    docker ps -a --filter "network=$ENGINE_NETWORK" --filter label=com.docker.compose.service=api --format 'playwright-api {{.Names}}: {{.Status}}'
    echo "証明書の期限: $(openssl x509 -in "$home/secret/tls/server.crt" -noout -enddate | cut -d= -f2)"
    openssl x509 -in "$home/secret/tls/server.crt" -noout -checkend $((14 * 86400)) >/dev/null || { echo '証明書の期限まで、14日を切っています'; bad=1; }
    last=$(find "$backup_dir" -maxdepth 1 -name 'pws-*.dump' 2>/dev/null | sort | tail -1 || true)
    echo "最後のバックアップ: ${last:-なし}"
    { [ -n "$last" ] && [ -z "$(find "$last" -mmin +1560)" ]; } || { echo '26時間以内のバックアップがありません'; bad=1; }
    for d in "$(docker info -f '{{.DockerRootDir}}')" "$backup_dir"; do
      used=$(df --output=pcent "$d" 2>/dev/null | tail -1 | tr -dc 0-9) || continue
      [ -n "$used" ] || continue
      echo "ディスクの使用率: $used%（$d）"; [ "$used" -lt 85 ] || { echo '空きが少なくなっています'; bad=1; }
    done
    [ -z "$bad" ] ;;
  logs) load; compose logs --tail 200 "$@" ;;
  admin)
    load; name=${1:?ログイン名を指定してください}
    if [ -t 0 ]; then read -rsp 'パスワード（12文字以上）: ' p; echo; read -rsp 'もう一度: ' q; echo; [ "$p" = "$q" ] || die '2つのパスワードが違います'; else IFS= read -r p || [ -n "$p" ]; fi
    printf '%s' "$p" | compose exec -T web node apps/server/dist/admin.js "$name" ;;
  tls)
    load; lock; check_tls "${1:?証明書を指定してください}" "${2:?秘密鍵を指定してください}"
    install -m 600 "$1" "$home/secret/tls/server.crt"; install -m 600 "$2" "$home/secret/tls/server.key"
    if healthy proxy; then send_tls; compose exec -T proxy nginx -q -s reload; echo '証明書を入れ替えました'; else echo '証明書を入れました。./pws.sh start で使い始めます'; fi ;;
  engine)
    load; name=${1:?名前を指定してください}; [[ $name =~ ^[a-z0-9][a-z0-9-]*$ ]] || die '名前には、英小文字・数字・ハイフンを使ってください'
    export ENGINE_NAME=$name ENGINE_ENV="$home/engines/$name.env"
    if [ ! -f "$ENGINE_ENV" ]; then install -m 600 "$home/system/engine.env.example" "$ENGINE_ENV"; echo "設定を作りました。書き換えてから、もう一度実行してください: $ENGINE_ENV"; exit; fi
    ENGINE_IMAGE=$(sed -n 's/^ENGINE_IMAGE=//p' "$ENGINE_ENV" | tail -1); export ENGINE_IMAGE
    engine_network
    c=(docker compose --progress quiet -p "$PROJECT-engine-$name" -f "$home/system/engine.yaml")
    case ${2:-up} in
      up)
        "${c[@]}" up -d --wait
        echo "動いています。画面の接続先には http://$name:3000 と書きます"
        [[ ",$(setting ENGINE_ALLOWED_HOSTS)," == *",$name:3000,"* ]] || echo "pws.env の ENGINE_ALLOWED_HOSTS に $name:3000 を加えて、./pws.sh start を実行してください" ;;
      down) "${c[@]}" down ;;
      *) die 'up か down を指定してください' ;;
    esac ;;
  backup) load; lock; backup ;;
  recover)
    load; lock; once web node apps/server/dist/recover.js "$@"
    [ "${1:-}" != restored ] || rm -f "$home/.restoring" ;;
  rollback)
    load; lock; restored; [ -d "$home/system.previous" ] || die '1つ前の版がありません'
    mv "$home/system" "$home/system.swap"; mv "$home/system.previous" "$home/system"; mv "$home/system.swap" "$home/system.previous"
    install -m 755 "$home/system/pws.sh" "$home/pws.sh.new"; mv "$home/pws.sh.new" "$home/pws.sh"
    load; echo "戻します: $PWS_IMAGE（DBの移行は戻りません）"; start ;;
  restore)
    load; lock; file=${1:?dumpファイルを指定してください}; [ -f "$file" ] || die "ファイルがありません: $file"
    image=$(sed -n 's/^image=//p' "$file.info" 2>/dev/null || true)
    echo "バックアップ: $file"
    [ -z "$image" ] || echo "取ったときの版: $image（今の版: $PWS_IMAGE。新しい版のバックアップは、古い版では使えません）"
    echo '今のDBは別の名前で残し、バックアップの時点に戻します。利用者は、終わるまで使えません。'
    if [ "${2:-}" != --yes ]; then read -rp '続けるには yes と入力してください: ' answer; [ "$answer" = yes ] || die '中止しました'; fi
    engine_network
    compose stop web worker
    compose up -d --wait db
    compose exec -T db pg_restore --list < "$file" >/dev/null || die 'バックアップを読めません。何も変えていません（./pws.sh start で元に戻ります）'
    old=pws_before_$(date +%Y%m%d%H%M%S)
    sql -d postgres -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'pws'" >/dev/null
    unfinished=; [ ! -f "$home/.restoring" ] || unfinished=yes
    touch "$home/.restoring"
    sql -d postgres -c "alter database pws rename to $old" -c 'create database pws' || { [ "$unfinished" ] || rm -f "$home/.restoring"; die 'DBの準備に失敗しました。./pws.sh status で状態を確かめてください'; }
    back() { sql -d postgres -c 'drop database pws with (force)' -c "alter database $old rename to pws"; [ "$unfinished" ] || rm -f "$home/.restoring"; die '戻せませんでした。元のDBに戻しました。./pws.sh start で、元の状態で起動できます'; }
    once roles || back
    compose exec -T db pg_restore -U postgres -d pws --exit-on-error --single-transaction < "$file" || back
    once migrate || back
    once seal || back
    report=$home/restore-$(date +%Y%m%d-%H%M%S).txt
    # 実行の中断を、時間のかかる証跡の複写より先に行う
    once web node apps/server/dist/recover.js restored 2>/dev/null | tee "$report" || die 'DBは戻しましたが、後始末に失敗しました。./pws.sh recover restored を実行してください。終わるまで起動できません'
    rm -f "$home/.restoring"
    [ ! -d "$backup_dir/artifacts" ] || mirror "$backup_dir/artifacts:/mirror:ro" "${PROJECT}_artifacts:/live" restore /mirror /live || die "DBは戻しましたが、証跡の複写に失敗しました。空きを確かめ、もう一度 restore を実行してください。前のDBは $old に残っています"
    once web node apps/server/dist/recover.js artifacts 2>/dev/null | tee -a "$report" || die '証跡の照合に失敗しました。./pws.sh recover artifacts を実行してください'
    cat <<M

戻しました。まだ起動していません。上の内容は $report に保存しました
  1. 証跡の数を確かめ、問題がなければ ./pws.sh recover artifacts --fix
  2. ./pws.sh start
  3. 利用者に、中断中の実行を確かめてもらう（backup-restore.md の「復元」の 8 と 9）
  4. 確認が終わったら、前のDBを消す: docker exec $PROJECT-db-1 dropdb -U postgres $old
M
    ;;
  *) usage >&2; exit 2 ;;
esac
