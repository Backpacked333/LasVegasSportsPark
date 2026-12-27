#!/usr/bin/env bash
# Runs the whole server stack on this machine from an empty database and proves the parts that only
# show in an emergency (spec §4.12, §5.8, §5.11, SPK-AT-028). CI runs it on every change; run it
# yourself with Docker and nothing else:
#
#   docker build --target runtime    -t sportspark-api:rehearsal .
#   docker build --target web        -t sportspark-web:rehearsal \
#     --build-arg VITE_AUTH_ISSUER=https://identity.example.test --build-arg VITE_AUTH_CLIENT_ID=staff-site \
#     --build-arg VITE_ORGANIZATION_SLUG=rehearsal --build-arg SPORTSPARK_WEB_CLIENT_ID=browser-app \
#     --build-arg SPORTSPARK_SUPPORT_PHONE=+17025550100 \
#     --build-arg SPORTSPARK_PRIVACY_URL=https://park.example.test/privacy \
#     --build-arg SPORTSPARK_TERMS_URL=https://park.example.test/terms \
#     --build-arg SPORTSPARK_IOS_BUNDLE_ID=org.example.app --build-arg SPORTSPARK_APPLE_TEAM_ID=ABCDE12345 .
#   docker build --target operations -t sportspark-operations:rehearsal .
#   ./deploy/rehearse.sh             (--keep leaves everything running to look at)
#
# What is real: the compose file, release.sh, the images, TLS everywhere, a PostgreSQL that
# refuses unencrypted connections, a session pooler with a small allowance in front of it, a
# password with $ in it, and a provider's own schema beside ours. What is not: the certificate
# authority is made here, so no certificate is requested from the internet, and nothing leaves
# this machine.
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
API=${API:-sportspark-api:rehearsal}
WEB=${WEB:-sportspark-web:rehearsal}
OPERATIONS=${OPERATIONS:-sportspark-operations:rehearsal}
POSTGRES=${POSTGRES:-postgres:16-bookworm}
POOLER=${POOLER:-edoburu/pgbouncer@sha256:60da975e9d47dd4785df5f855ee803dd54a185cc9509a6c81497b18756cabc08}
HTTPS_PORT=${HTTPS_PORT:-18443}
HTTP_PORT=${HTTP_PORT:-18080}
keep=false
[ "${1:-}" = --keep ] && keep=true

name=spk-rehearsal
work=$(mktemp -d)
step() { printf '\n=== %s\n' "$*"; }
fail() { printf '\nREHEARSAL FAILED: %s\n' "$*" >&2; exit 1; }
finish() {
  status=$?
  if $keep; then
    echo "left running: cd $work && ./stack.sh ps"
    return
  fi
  if [ -f "$work/current.env" ] || [ -f "$work/next.env" ]; then
    (cd "$work" && RELEASE_FILE=$([ -f current.env ] && echo current.env || echo next.env) ./stack.sh down --volumes --timeout 5 >/dev/null 2>&1) || true
  fi
  docker rm --force --volumes $name-db $name-pooler $name-db2 $name-inbox >/dev/null 2>&1 || true
  docker volume rm "${name}_caddy-data" "${name}_caddy-config" >/dev/null 2>&1 || true
  docker network rm $name >/dev/null 2>&1 || true
  docker run --rm --user 0 -v "$work:/work" "$OPERATIONS" sh -c 'rm -rf /work/backups /work/tls' >/dev/null 2>&1 || true
  rm -rf "$work"
  exit $status
}
trap finish EXIT

# It does not build them: images from before a change prove nothing about it.
for image in "$API" "$WEB" "$OPERATIONS"; do
  echo "$image was built $(docker image inspect --format '{{.Created}}' "$image" | cut -c1-19)Z"
done

# --- A certificate authority, two databases and a pooler ------------------------------------------
step 'a managed database: TLS only, behind a session pooler, with the provider’s own schema'
password='p@ss$w0rd#100%'
encoded='p%40ss%24w0rd%23100%25'
mkdir -p "$work/tls"
(
  cd "$work/tls"
  openssl ecparam -name prime256v1 -genkey -noout -out ca.key
  openssl req -x509 -new -key ca.key -days 30 -subj '/CN=Rehearsal authority' -out ca.crt \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign'
  for host in $name-db $name-pooler $name-db2; do
    openssl ecparam -name prime256v1 -genkey -noout -out "$host.key"
    openssl req -new -key "$host.key" -subj "/CN=$host" -out "$host.csr"
    openssl x509 -req -in "$host.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 \
      -extfile <(echo "subjectAltName=DNS:$host") -out "$host.crt"
  done
) 2>/dev/null
cat >"$work/tls/pg_hba.conf" <<'HBA'
local all all trust
hostssl all all all scram-sha-256
hostnossl all all all reject
HBA
cat >"$work/tls/pgbouncer.ini" <<INI
[databases]
* = host=$name-db port=5432
[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 5432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = session
; Everything a release opens at once must fit in here (deploy/.env.production.example).
default_pool_size = 18
max_client_conn = 200
client_tls_sslmode = require
client_tls_key_file = /etc/pgbouncer/server.key
client_tls_cert_file = /etc/pgbouncer/server.crt
server_tls_sslmode = verify-full
server_tls_ca_file = /etc/pgbouncer/ca.crt
INI
printf '"app" "%s"\n' "$password" >"$work/tls/userlist.txt"
docker network create $name >/dev/null
database() {
  docker create --name "$1" --network $name -e POSTGRES_USER=app -e POSTGRES_PASSWORD="$password" \
    -e POSTGRES_DB=postgres "$POSTGRES" -c ssl=on -c ssl_cert_file=/tls/server.crt \
    -c ssl_key_file=/tls/server.key -c hba_file=/tls/pg_hba.conf >/dev/null
  mkdir -p "$work/tls/$1"
  cp "$work/tls/$1.crt" "$work/tls/$1/server.crt"
  cp "$work/tls/$1.key" "$work/tls/$1/server.key"
  cp "$work/tls/pg_hba.conf" "$work/tls/$1/"
  # Copied, not mounted: the server insists on owning its key.
  tar -C "$work/tls/$1" --owner=999 --group=999 --mode=0600 -c . | docker cp - "$1:/tls" 2>/dev/null ||
    tar -C "$work/tls" --owner=999 --group=999 --transform "s#^$1#tls#" -c "$1" | docker cp - "$1:/"
  docker start "$1" >/dev/null
}
sql() { docker exec -i "$1" psql -qtA -v ON_ERROR_STOP=1 -U app -d "${3:-postgres}" -c "$2"; }
for db in $name-db $name-db2; do database "$db"; done
for db in $name-db $name-db2; do
  for _ in $(seq 60); do docker exec "$db" pg_isready -q -h 127.0.0.1 -U app 2>/dev/null && break; sleep 1; done
  sql "$db" 'create schema auth; create table auth.users (id int primary key); insert into auth.users values (1)' >/dev/null
done
docker create --name $name-pooler --network $name --entrypoint pgbouncer "$POOLER" /etc/pgbouncer/pgbouncer.ini >/dev/null
mkdir "$work/tls/pooler"
cp "$work/tls/pgbouncer.ini" "$work/tls/userlist.txt" "$work/tls/ca.crt" "$work/tls/pooler/"
cp "$work/tls/$name-pooler.crt" "$work/tls/pooler/server.crt"
cp "$work/tls/$name-pooler.key" "$work/tls/pooler/server.key"
chmod 644 "$work"/tls/pooler/*
docker cp "$work/tls/pooler/." "$name-pooler:/etc/pgbouncer/"
docker start $name-pooler >/dev/null

# --- Somewhere for alerts to arrive ---------------------------------------------------------------
docker run --detach --no-healthcheck --name $name-inbox --network $name "$API" node -e '
  require("http").createServer((q, r) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => {
    console.log(JSON.parse(b).text); r.end("ok"); }); }).listen(8080)' >/dev/null

# --- The server's folder --------------------------------------------------------------------------
cp "$here/docker-compose.production.yml" "$here/release.sh" "$here/stack.sh" "$work/"
sed -E -e "s#^STACK_NAME=.*##" -e "s#^SITE_ADDRESS=.*#SITE_ADDRESS=park.internal, links.park.internal#" \
  -e "s#^ACME_EMAIL=.*#ACME_EMAIL=nobody@park.internal#" \
  -e "s#^AUTH_ISSUER=.*#AUTH_ISSUER=https://identity.example.test#" \
  -e "s#^AUTH_JWKS_URL=.*#AUTH_JWKS_URL=https://identity.example.test/jwks.json#" \
  -e "s#^AUTH_AUDIENCE=.*#AUTH_AUDIENCE=sportspark#" \
  -e "s#^BACKUP_ENCRYPTION_KEY=.*#BACKUP_ENCRYPTION_KEY=$(openssl rand -hex 32)#" \
  -e "s#^METRICS_TOKEN=.*#METRICS_TOKEN=$(openssl rand -hex 32)#" \
  -e "s#^ALERT_WEBHOOK_URL=.*#ALERT_WEBHOOK_URL=http://$name-inbox:8080/#" \
  "$here/.env.production.example" >"$work/.env.production"
# A # in a password must be written %23 in the address, or the address ends there.
{
  echo "DATABASE_URL=postgres://app:p%40ss\$w0rd%23100%25@$name-pooler:5432/postgres"
  echo "STACK_NAME=$name"
  echo "HTTPS_PORT=$HTTPS_PORT"
  echo "HTTP_PORT=$HTTP_PORT"
  echo 'WATCH_EVERY_SECONDS=10'
} >>"$work/.env.production"
cat >"$work/docker-compose.override.yml" <<YAML
networks:
  default: { name: $name, external: true }
volumes:
  caddy-data: { name: ${name}_caddy-data, external: true }
services:
  watch:
    environment: { NODE_EXTRA_CA_CERTS: /ca.crt }
    volumes: ['./tls/ca.crt:/ca.crt:ro']
YAML
docker volume create "${name}_caddy-data" >/dev/null
# The proxy signs its own certificate for a .internal name; give it the authority made above.
docker run --rm -v "${name}_caddy-data:/data" -v "$work/tls:/tls:ro" --entrypoint sh "$WEB" -c '
  mkdir -p /data/caddy/pki/authorities/local && cd /data/caddy/pki/authorities/local &&
  cp /tls/ca.crt root.crt && cp /tls/ca.key root.key && chmod 600 root.key'

# --- Releases: A lacks the newest migration, B has it, C and D are broken -------------------------
id() { docker image inspect --format '{{.Id}}' "$1"; }
variant() { # variant <image> <tag> <commit> <Dockerfile lines>
  printf 'FROM %s\nENV SOURCE_COMMIT=%s\n%s\n' "$1" "$3" "$4" | docker build --quiet --tag "$2" - >/dev/null
}
newest=$(docker run --rm "$API" sh -c 'ls /app/packages/db/migrations | sort | tail -n 1')
variant "$API" $name-api:a rehearsal-a "USER root
RUN rm /app/packages/db/migrations/$newest
USER node"
variant "$API" $name-api:b rehearsal-b ''
variant "$API" $name-api:c rehearsal-c 'CMD ["node", "-e", "console.error(\"this build cannot start\"); process.exit(1)"]'
variant "$API" $name-api:d rehearsal-d 'USER root
RUN echo "setInterval(() => {}, 1000)" > /app/apps/api/dist/worker.js
USER node'
for r in a b c d; do
  cat >"$work/$r.release" <<RELEASE
RELEASE_VERSION=rehearsal-$r
API_IMAGE=$(id $name-api:$r)
WEB_IMAGE=$(id "$WEB")
OPERATIONS_IMAGE=$(id "$OPERATIONS")
RELEASE
done
# The same release with a sign-in page of the site's own, which names the browser app's address.
for address in elsewhere play; do
  variant "$WEB" $name-web:$address rehearsal-b \
    "RUN echo '\"browser-app=https://$address.park.internal/sign-in\"' > /srv/staff/assets/own.js"
  sed "s#^WEB_IMAGE=.*#WEB_IMAGE=$(id $name-web:$address)#" "$work/b.release" >"$work/$address.release"
done

cd "$work"
release() { # release <file or option> <expected exit code>
  set +e
  ./release.sh "$1"
  local code=$?
  set -e
  [ "$code" = "$2" ] || fail "release.sh $1 ended with $code, expected $2"
}
ready() { ./stack.sh exec -T api node dist/cli/ready.js 2>&1; }
answers() { # answers <beginning> <when>: what the API says about itself
  local answer
  answer=$(ready || true)
  [[ $answer == "$1"* ]] || fail "$2 the API answers: $answer"
}
# Not `docker logs | grep -q`: grep stops reading at the first match, which fails the pipe.
told() { [[ $(docker logs $name-inbox 2>&1) == *"$1"* ]]; }
serves() { # serves <commit>: what a visitor sees through the proxy, over TLS
  local seen
  seen=$(curl --noproxy '*' --silent --show-error --cacert tls/ca.crt --resolve "park.internal:$HTTPS_PORT:127.0.0.1" \
    "https://park.internal:$HTTPS_PORT/v1/ready")
  [[ $seen == *"\"version\":\"$1\""* ]] || fail "the site serves another build than $1: $seen"
}

step 'an empty server and an empty database: release A'
release a.release 0
serves rehearsal-a
[ "$(sql $name-db "select count(*) from auth.users")" = 1 ] || fail 'the provider’s schema was touched'
for service in web api worker backup watch; do
  state=$(./stack.sh ps --format '{{.Health}}' $service)
  [ "$state" = healthy ] || fail "$service is $state"
done
curl --noproxy '*' --silent --output /dev/null --write-out '%{http_code} %{redirect_url}\n' \
  --resolve "park.internal:$HTTP_PORT:127.0.0.1" "http://park.internal:$HTTP_PORT/" | grep -q '^30[18] https://' ||
  fail 'http is not redirected to https'

step 'the links of the customer app open their own page, and the phones get the file they ask for'
# The release checked the page and the headers already. This image was built with the identifiers of
# the iPhone app only, so one file is there and the other is not.
visit() { # visit <host> <path>: the answer, then its status and type
  curl --noproxy '*' --silent --show-error --cacert tls/ca.crt --resolve "$1:$HTTPS_PORT:127.0.0.1" \
    --write-out '\n%{http_code} %{content_type}' "https://$1:$HTTPS_PORT$2"
}
for site in park.internal links.park.internal; do
  page=$(visit $site '/link?to=inbox')
  [[ $page == *'/link/link.js'*'200 text/html'* ]] || fail "$site/link is not the page behind the links"
  [[ $(visit $site /.well-known/apple-app-site-association) == *'ABCDE12345.org.example.app'*'200 application/json' ]] ||
    fail "$site does not answer the iPhones"
  [[ $(visit $site /.well-known/assetlinks.json) == *'404 ' ]] || fail "$site answers Android with something else than 404"
  [[ $(visit $site /v1/ready) == *'"version":"rehearsal-a"'* ]] || fail "$site does not serve the API"
done

step 'the first backup was taken by itself, encrypted'
for _ in $(seq 60); do
  [ "$(sql $name-db 'select count(*) from database_backups')" != 0 ] && break
  sleep 2
done
sql $name-db "select file_name || ' ' || size_bytes || ' bytes, encrypted ' || encrypted from database_backups"
answers ready 'after the first backup'

step 'every database connection is cut: nothing stops, and the API answers again'
sql $name-db "select count(pg_terminate_backend(pid)) || ' connections cut' from pg_stat_activity where usename = 'app' and pid <> pg_backend_pid() and backend_type = 'client backend'"
sleep 2
serves rehearsal-a
for service in api worker; do
  container=$(./stack.sh ps --quiet $service)
  [ "$(docker inspect --format '{{.RestartCount}}' "$container")" = 0 ] || fail "$service stopped when the database went away"
done

step 'release B brings a migration: a backup first, then the migration, while A keeps serving'
before=$(sql $name-db 'select count(*) from database_backups')
release b.release 0
serves rehearsal-b
[ "$(sql $name-db 'select count(*) from database_backups')" -gt "$before" ] || fail 'no backup was taken before the migration'

step 'release C cannot start: B keeps serving, untouched'
container=$(./stack.sh ps --quiet api)
release c.release 1
serves rehearsal-b
[ "$(./stack.sh ps --quiet api)" = "$container" ] || fail 'the running API was replaced'

step 'release D starts but its worker does no work: B is put back, with its own compose file'
# The compose file that comes with D can never be healthy, whatever the images are.
sed -i "s#dist/cli/worker-health.js#dist/cli/no-such-check.js#" docker-compose.production.yml
HEALTHY_SECONDS=${WORKER_WAIT:-300} release d.release 1
serves rehearsal-b
answers ready 'after going back'

step 'going back by hand: A serves on the newer database, and says so; then B again'
release --previous 0
serves rehearsal-a
answer=$(ready)
printf '%s\n' "$answer"
grep -q '^degraded .*missing from this build' <<<"$answer" || fail 'A does not report the newer database'

step 'the connection is lost while B is put back: it is finished all the same'
./release.sh --previous 2>&1 | head -n 1 || true
for _ in $(seq 150); do
  [[ $(tail -n 1 releases/history.log) == *'rehearsal-b released' ]] && break
  sleep 2
done
serves rehearsal-b
[ "$(sed -n 's/^RELEASE_VERSION=//p' current.env)" = rehearsal-b ] || fail 'the release was not finished'
cp "$here/docker-compose.production.yml" .

step 'the browser app opens at an address of its own, and the links lead there'
app=https://play.park.internal
cp .env.production before.env
{ echo 'CUSTOMER_WEB=on'; echo "CUSTOMER_WEB_ORIGIN=$app"; echo 'AUTH_CUSTOMER_WEB_CLIENT_ID=another-client'; } >>.env.production
release b.release 2 # an image built for another client id is refused before anything is replaced
[[ $(visit park.internal /link?to=inbox) == *'/link/link.js'* ]] || fail 'the refused release changed the links'
sed -i 's#^AUTH_CUSTOMER_WEB_CLIENT_ID=.*#AUTH_CUSTOMER_WEB_CLIENT_ID=browser-app#' .env.production
release elsewhere.release 2 # so is one whose sign-in page would send families somewhere else
# release.sh checks both addresses from inside, with their real names and certificates: headers, the
# page, the links and who may ask for a session.
release play.release 0
[[ $(visit play.park.internal '/link/?to=inbox') == *'/_expo/'*'200 text/html'* ]] || fail 'the browser app is not served'
[[ $(visit play.park.internal /.well-known/apple-app-site-association) == *'ABCDE12345.org.example.app'*'200 application/json' ]] ||
  fail 'the browser app’s address does not answer the iPhones'
moved=$(curl --noproxy '*' --silent --cacert tls/ca.crt --resolve "links.park.internal:$HTTPS_PORT:127.0.0.1" \
  --output /dev/null --write-out '%{redirect_url}' "https://links.park.internal:$HTTPS_PORT/link/?to=inbox&id=1")
[ "$moved" = "$app/link/?to=inbox&id=1" ] || fail "a link leads to $moved"
[[ $(visit park.internal /) != *'/_expo/'* ]] || fail 'the staff site’s address serves the browser app'
# The watch looks at the second address too, and says so when that one alone is wrong.
./stack.sh exec -T watch node /app/scripts/watch.mjs --once 2>&1 | grep -q 'nothing urgent is wrong' ||
  fail 'the watch finds something wrong with the browser app'
# Without the inbox, which the next step reads.
said=$(./stack.sh exec -T -e ALERT_WEBHOOK_URL= -e WATCH_APP_URL=https://park.internal watch node /app/scripts/watch.mjs --once 2>&1 || true)
[[ $said == *'(alerts.md: browser_app)'* ]] || fail "the watch does not notice a missing browser app: $said"
cp before.env .env.production
release b.release 0
curl --noproxy '*' --silent --cacert tls/ca.crt --resolve "play.park.internal:$HTTPS_PORT:127.0.0.1" \
  --output /dev/null "https://play.park.internal:$HTTPS_PORT/" && fail 'the browser app is still there after it was turned off'

step 'the API stops: a person is told, and told again when it is back'
./stack.sh stop api
for _ in $(seq 60); do told URGENT && break; sleep 2; done
told URGENT || fail 'no alert arrived'
# §4.14: a phone that asks for its private calendar meanwhile does not leave its address in a log.
[[ $(visit park.internal /v1/calendar-feeds/A-PRIVATE-ADDRESS.ics) == *'502 '* ]] || fail 'the proxy answers for an API that is away'
./stack.sh logs web >web.log 2>&1
grep -q 'http.log.error' web.log || fail 'the proxy does not log that the API is away'
grep -q 'A-PRIVATE-ADDRESS' web.log && fail 'the proxy writes private addresses into its log'
./stack.sh start api
for _ in $(seq 60); do told '- Over: ' && break; sleep 2; done
docker logs $name-inbox 2>&1 | tail -n 8
told '- Over: ' || fail 'no message that it is over'

step 'a backup is checked, then restored into a second database over TLS'
# A rental in the price list: the constraint on its terms once stopped every restore.
sql $name-db "insert into organizations (id, slug, name)
    values ('01a1c000-0000-7000-8000-0000000000c1', 'rehearsal', 'Rehearsal');
  insert into entitlement_definitions (id, organization_id, name, kind, scope, equivalence_scope, created_by)
    values ('01a1c000-0000-7000-8000-0000000000e1', '01a1c000-0000-7000-8000-0000000000c1', 'Field rental',
      'rental_resource', '{\"staffing\": [], \"resources\": {\"count\": 1, \"resourceIds\": [\"any\"]}}', 'none',
      '{\"kind\": \"system\"}')" >/dev/null
./stack.sh run --rm --no-deps backup node dist/cli/backup-service.js --once
./stack.sh run --rm --no-deps backup node dist/cli/backup-service.js --check
[ "$(sql $name-db 'select bool_and(passed) from database_backup_checks')" = t ] || fail 'the check was not recorded'
newest_backup=$(./stack.sh run --rm --no-deps backup node dist/cli/backup-service.js --list | tail -n 1 | cut -f 1 | tr -d '\r')
grep -aq 'btree_gist\|CREATE TABLE' "backups/$newest_backup" 2>/dev/null && fail 'the backup is readable without its key'
./stack.sh run --rm --no-deps -e TARGET_DATABASE_URL="postgres://app:p%40ss\$w0rd%23100%25@$name-db2:5432/postgres" \
  -e TARGET_DATABASE_SSL=verify-full -e TARGET_DATABASE_SSL_CA_PATH=/ca.crt -v "$work/tls/ca.crt:/ca.crt:ro" \
  backup node dist/cli/restore.js --in "/backups/$newest_backup" --operator 'rehearsal' | tail -n 3
[ "$(sql $name-db2 "select count(*) || ' ' || bool_and(schema_current) from database_restores")" = '1 true' ] ||
  fail 'the restore was not recorded as complete'
[ "$(sql $name-db2 'select count(*) from schema_migrations')" = "$(sql $name-db 'select count(*) from schema_migrations')" ] ||
  fail 'the restored database has other migrations'
[ "$(sql $name-db2 'select count(*) from entitlement_definitions')" = 1 ] || fail 'the rental was not restored'
[ "$(sql $name-db2 'select count(*) from auth.users')" = 1 ] || fail 'the second provider’s schema was touched'

step 'the newest backup is damaged on the disk: its check fails and a person is told'
docker run --rm --user 0 -v "$work/backups:/backups" "$OPERATIONS" \
  sh -c "printf damaged | dd of='/backups/$newest_backup' bs=1 seek=200 conv=notrunc status=none"
if ./stack.sh run --rm --no-deps backup node dist/cli/backup-service.js --check; then fail 'a damaged backup passed its check'; fi
answers 'degraded rehearsal-b the last test restore of a database backup failed' 'after the damage'
for _ in $(seq 60); do told backup_check && break; sleep 2; done
told backup_check || fail 'nobody was told about the damaged backup'
./stack.sh run --rm --no-deps backup node dist/cli/backup-service.js --once
./stack.sh run --rm --no-deps backup node dist/cli/backup-service.js --check
answers ready 'after a new backup passed its check'

step 'an unencrypted connection is refused before it is tried'
set +e
refused=$(docker run --rm -e DATABASE_URL="postgres://app:$encoded@$name-pooler:5432/postgres" "$API" \
  node /app/packages/db/dist/cli/migrate.js --status 2>&1)
code=$?
set -e
[ $code = 2 ] && [[ $refused == *'DATABASE_SSL must be require'* ]] || fail "exit $code: $refused"

printf '\nThe rehearsal passed: empty server, release, migration, two broken releases, going back,\nthe browser app on and off, lost connections, alert, backup, check, restore and a damaged backup.\n'
