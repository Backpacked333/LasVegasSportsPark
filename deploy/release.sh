#!/usr/bin/env bash
# Puts one release on this server and keeps it only when it is healthy (spec §4.1, §5.8, §5.11).
#
#   ./release.sh releases/<version>.env   install a release (the deploy workflow does this)
#   ./release.sh --previous               put the release before this one back
#   options: --skip-backup                do not take the backup before migrations
#            --dry-run                    check, pull and list the migrations; change nothing
#
# A release file has four lines, each image named by its exact digest:
#   RELEASE_VERSION=<commit>
#   API_IMAGE=<registry>/sportspark-api@sha256:<digest>
#   WEB_IMAGE=<registry>/sportspark-web@sha256:<digest>
#   OPERATIONS_IMAGE=<registry>/sportspark-operations@sha256:<digest>
#
# In order: check the settings, pull the images, back the database up when it will change, apply
# the migrations, start the new API beside the running one without traffic and wait until it is
# ready, then replace the API, the worker and the site and wait until all are healthy. When the
# new release is not healthy the previous one is put back and the script ends with an error. The
# migrations stay: every migration keeps working with the release before it (production.md §2).
#
# Each release keeps the compose file it was installed with (current.yml, previous.yml,
# releases/<version>.yml), so going back brings back the services as they were and not only the
# images. Once started, a release goes on to its end even when the connection that started it is
# lost; what it said is in releases/logs.
#
# Exit codes: 0 released; 1 not released, the previous release serves; 2 nothing was tried;
#             3 not healthy and nothing to go back to, or going back failed: a person must look.
set -euo pipefail
self=$(readlink -f "$0")
cd "$(dirname "$self")"

# Stopping half-way would leave a release that nobody checked and nobody put back. So the work runs
# in a session of its own and writes to a file, and this process only shows the file.
if [ -z "${RELEASE_LOG:-}" ]; then
  mkdir -p releases/logs
  find releases/logs -name '*.log' -printf '%T@ %p\n' | sort -rn | awk 'NR > 19 {print $2}' | xargs -r rm -f
  RELEASE_LOG=$(mktemp "releases/logs/$(date -u +%Y%m%dT%H%M%SZ)-XXXX.log")
  export RELEASE_LOG
  setsid "$self" "$@" >"$RELEASE_LOG" 2>&1 </dev/null &
  work=$!
  tail --lines=+1 --follow --pid="$work" "$RELEASE_LOG" || true
  code=0
  wait "$work" || code=$?
  exit "$code"
fi

READY_SECONDS=${READY_SECONDS:-180}
HEALTHY_SECONDS=${HEALTHY_SECONDS:-300}
KEEP_RELEASES=${KEEP_RELEASES:-3}

say() { printf '%s  %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
refuse() { printf 'Not released: %s\n' "$*" >&2; exit 2; }

target='' skip_backup=false dry_run=false
for argument in "$@"; do
  case $argument in
    --previous) target=previous.env ;;
    --skip-backup) skip_backup=true ;;
    --dry-run) dry_run=true ;;
    -*) refuse "unknown option $argument" ;;
    *) target=$argument ;;
  esac
done
[ -n "$target" ] || refuse 'name a release file, or --previous (see the top of this script)'
[ -f "$target" ] || refuse "there is no file $target$([ "$target" = previous.env ] && echo ': no earlier release was installed here')"

# --- What this server must have -----------------------------------------------------------------
command -v docker >/dev/null || refuse 'Docker is not installed on this server'
compose_version=$(docker compose version --short 2>/dev/null || true)
[ -n "$compose_version" ] || refuse 'the Docker Compose plugin is not installed on this server'
if [ "$(printf '%s\n' 2.30.0 "${compose_version#v}" | sort -V | head -n 1)" != 2.30.0 ]; then
  refuse "Docker Compose $compose_version is too old: 2.30 or newer is needed"
fi
if [ -z "${ENV_FILE:-}" ]; then
  if [ -f .env.production ]; then ENV_FILE=.env.production; else ENV_FILE=.env.staging; fi
fi
export ENV_FILE
[ -f "$ENV_FILE" ] || refuse 'no environment file: copy .env.production.example to .env.production on the server and fill it in'
setting() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }
for name in DATABASE_URL SITE_ADDRESS ACME_EMAIL; do
  [ -n "$(setting "$name")" ] || refuse "$name is empty in $ENV_FILE"
done
if grep -qE '^[A-Z0-9_]+=(".*"|'"'.*'"')$' "$ENV_FILE"; then
  refuse "$ENV_FILE has values in quotation marks; write them without, they are taken exactly as written"
fi
# A space or a Windows line ending is invisible in an editor and would become part of the value.
if hidden=$(grep -nE '^[A-Z0-9_]+=([[:space:]]+.*|.*[[:space:]])$' "$ENV_FILE" | cut -d = -f 1 | paste -sd ' '); then
  [ -z "$hidden" ] || refuse "$ENV_FILE has a space or a Windows line ending before or after a value (line:name $hidden); values are taken exactly as written"
fi
# Between two names the proxy needs the space, and the watch the comma.
if ! [[ $(setting SITE_ADDRESS) =~ ^[^,[:space:]]+(,\ [^,[:space:]]+)*$ ]]; then
  refuse "SITE_ADDRESS in $ENV_FILE needs a comma and a space between two names: name.example.org, other.example.org"
fi
# The browser app needs a name of its own: a browser separates two sites by their names (ADR-012).
browser_app='' links_to=''
if [ "$(setting CUSTOMER_WEB)" = on ]; then
  browser_app=$(setting CUSTOMER_WEB_ORIGIN)
  links_to=$browser_app
  if [[ ", $(setting SITE_ADDRESS | sed -E 's#https?://##g'), " == *", ${browser_app#https://}, "* ]]; then
    refuse "CUSTOMER_WEB_ORIGIN in $ENV_FILE is also in SITE_ADDRESS: the browser app needs another name than the staff site, such as play.example.org"
  fi
fi
# The file holds the database password: only this user may read it.
chmod 600 "$ENV_FILE"

release_value() { sed -n "s/^$1=//p" "$target" | tail -n 1; }
version=$(release_value RELEASE_VERSION)
[[ $version =~ ^[A-Za-z0-9._-]{1,100}$ ]] || refuse "$target has no RELEASE_VERSION"
images=()
for name in API_IMAGE WEB_IMAGE OPERATIONS_IMAGE; do
  image=$(release_value "$name")
  # A bare sha256:<id> is an image that already exists on this machine (rehearsals).
  [[ $image =~ ^([a-z0-9./:_-]+@)?sha256:[0-9a-f]{64}$ ]] ||
    refuse "$name in $target must be an image with its exact digest (name@sha256:...)"
  images+=("$image")
done

exec 9>.release.lock
flock -n 9 || refuse 'another release is running on this server'

mkdir -p releases
# From here on the new release is addressed as a file of its own, so current.env keeps naming what
# runs until the new one is healthy.
cp "$target" next.env
# The compose file this release was installed with, when it was here before; else the one beside us.
if [ -f "${target%.env}.yml" ]; then cp "${target%.env}.yml" next.yml; else cp docker-compose.production.yml next.yml; fi
new() { RELEASE_FILE=next.env ./stack.sh "$@"; }
now() { RELEASE_FILE=current.env ./stack.sh "$@"; }
project=$(setting STACK_NAME)
candidate=${project:-sportspark}-candidate

record() { printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$version" "$1" >>releases/history.log; }
cleanup() {
  docker rm --force "$candidate" >/dev/null 2>&1 || true
  rm -f next.env next.yml
}
trap cleanup EXIT

# --- Pull and check, with nothing changed yet ---------------------------------------------------
say "release $version"
for image in "${images[@]}"; do
  # A digest names exactly one content, so an image that is here is never asked for again: going
  # back must work without the registry, which this server is signed out of between releases.
  docker image inspect "$image" >/dev/null 2>&1 && continue
  [[ $image != sha256:* ]] || refuse "image $image is not on this machine"
  docker pull --quiet "$image" >/dev/null || refuse "could not pull $image"
done
say 'images are here'

new run --rm --no-deps --quiet-pull api node dist/cli/check-config.js ||
  refuse "the settings in $ENV_FILE are not accepted (above)"

if [ -n "$browser_app" ]; then
  # A release from before the browser app has no such file, and its links do not lead there either.
  built_for=$(docker run --rm --entrypoint cat "${images[1]}" /srv/customer.client-id 2>/dev/null) || links_to=''
  if [ "$built_for" != "$(setting AUTH_CUSTOMER_WEB_CLIENT_ID)" ]; then
    problem='was built without the browser app (production.md section 3e)'
    [ -z "$built_for" ] || problem="was built for the client id $built_for, not the one in AUTH_CUSTOMER_WEB_CLIENT_ID"
    # Going back must work, also to a release from before the browser app.
    [ "$target" = previous.env ] || refuse "CUSTOMER_WEB is on, and this release $problem"
    say "WARNING: families who use the browser app cannot get in: this release $problem"
    browser_app=''
  fi
  # With a sign-in page of our own, the staff site was built with the one address the answer goes to.
  if [ -n "$browser_app" ] && docker run --rm --entrypoint grep "${images[1]}" -rqF "$built_for=" /srv/staff/assets &&
    ! docker run --rm --entrypoint grep "${images[1]}" -rqF "$built_for=$browser_app/sign-in" /srv/staff/assets; then
    problem="sends people who sign in to another address than $browser_app/sign-in (VITE_AUTH_APP_CLIENT_IDS)"
    [ "$target" = previous.env ] || refuse "CUSTOMER_WEB is on, and this release $problem"
    say "WARNING: nobody can sign in to the browser app: this release $problem"
  fi
fi

plan=$(new run --rm --no-deps migrate node /app/packages/db/dist/cli/migrate.js --dry-run 2>&1) || {
  printf '%s\n' "$plan" >&2
  refuse 'the migrations could not be listed (above)'
}
printf '%s\n' "$plan"
summary=$(printf '%s\n' "$plan" | grep -E '^dry run: ' | tail -n 1)
pending=$(printf '%s\n' "$summary" | sed -nE 's/^dry run: ([0-9]+) .*/\1/p')
applied=$(printf '%s\n' "$summary" | sed -nE 's/.*; ([0-9]+) already applied.*/\1/p')
[ -n "$pending" ] && [ -n "$applied" ] || refuse 'could not read the list of migrations'
if $dry_run; then
  say "dry run: $pending migration(s) would be applied; nothing was changed"
  exit 0
fi

# The backup container runs as an ordinary user, which must own the folder it writes to.
backups=$(setting BACKUP_HOST_DIR)
backups=${backups:-./backups}
mkdir -p "$backups"
docker run --rm --user 0 --volume "$(readlink -f "$backups"):/backups" "${images[2]}" \
  sh -c 'chown postgres:postgres /backups && chmod 700 /backups'

if [ -z "$(setting BACKUP_DIR)$(setting BACKUP_S3_ENDPOINT)" ] &&
  [ "$(setting BACKUP_ARRANGEMENT)" != managed ]; then
  say '############################################################################'
  say "WARNING: NOBODY IS BACKING UP THIS DATABASE. Set BACKUP_DIR in $ENV_FILE."
  say '############################################################################'
elif [ "$pending" -gt 0 ] && [ "$applied" -gt 0 ] && ! $skip_backup; then
  if [ -n "$(setting BACKUP_DIR)$(setting BACKUP_S3_ENDPOINT)" ]; then
    say 'backing up before the database changes'
    new run --rm --no-deps backup node dist/cli/backup-service.js --once ||
      refuse 'the backup before the migrations failed (above); fix it, or pass --skip-backup when a fresh backup exists elsewhere'
  else
    say 'the database provider makes the backups; none is taken here before the migrations'
  fi
fi

# --- The database -------------------------------------------------------------------------------
if [ "$pending" -gt 0 ]; then
  say "applying $pending migration(s)"
  new run --rm --no-deps migrate || {
    record 'migrations failed'
    say 'a migration failed and was rolled back (above); the running release is untouched'
    exit 1
  }
fi

# --- The new API without traffic ----------------------------------------------------------------
say 'starting the new API without traffic'
docker rm --force "$candidate" >/dev/null 2>&1 || true
new run --detach --no-deps --name "$candidate" api >/dev/null
answer='' ready=false
deadline=$((SECONDS + READY_SECONDS))
while [ "$SECONDS" -lt "$deadline" ]; do
  if [ "$(docker inspect --format '{{.State.Running}}' "$candidate" 2>/dev/null)" != true ] ||
    [ "$(docker inspect --format '{{.RestartCount}}' "$candidate" 2>/dev/null)" != 0 ]; then
    answer='it stopped'
    break
  fi
  if answer=$(docker exec "$candidate" node dist/cli/ready.js 2>&1); then
    ready=true
    break
  fi
  sleep 2
done
if $ready && [ "$(printf '%s' "$answer" | awk '{print $2}')" != "$version" ]; then
  ready=false
  answer="it says it is build $(printf '%s' "$answer" | awk '{print $2}'), not $version"
fi
if ! $ready; then
  record 'refused: new API not ready'
  say "the new API is not ready: ${answer:-no answer}"
  docker logs --tail 30 "$candidate" 2>&1 | sed 's/^/    /' || true
  say 'nothing was replaced: the release that was running still serves'
  [ -f current.env ] && exit 1
  exit 3
fi
say "the new API answers: $answer"
docker rm --force "$candidate" >/dev/null

# --- Replace, wait, and go back when it is not healthy ------------------------------------------
bring_up() {
  "$1" up --detach --no-build --remove-orphans --wait --wait-timeout "$HEALTHY_SECONDS" || return 1
  # Docker Compose 5.1.3 sometimes ends well when the time is over and a service never became
  # healthy, so every service is asked for itself.
  local services states service
  services=$("$1" config --services) && states=$("$1" ps --all --format '{{.Service}} {{.Health}}') || return 1
  [ -n "$services" ] || return 1
  for service in $services; do
    grep -qx "$service healthy" <<<"$states" || return 1
  done
}
# What a visitor gets: the certificate, every security header, the page and the API behind it.
visit() {
  local address
  address=$(setting SITE_ADDRESS)
  "$1" exec -T watch node /app/scripts/check-staff-headers.mjs --wait 90 \
    ${links_to:+--browser-app "$links_to"} \
    "https://$(printf '%s' "${address%%,*}" | sed -E 's#^[a-z]+://##; s#[:/ ].*$##')" || return 1
  [ -z "$browser_app" ] ||
    "$1" exec -T watch node /app/scripts/check-customer-site.mjs --wait 90 "$browser_app"
}

say 'replacing the API, the worker and the site'
if bring_up new && visit new; then
  if [ -f current.env ] && ! cmp -s current.env next.env; then
    cp current.env previous.env
    if [ -f current.yml ]; then cp current.yml previous.yml; else rm -f previous.yml; fi
  fi
  cp next.env current.env
  cp next.yml current.yml
  cp next.env "releases/$version.env"
  cp next.yml "releases/$version.yml"
  record released
  say "released $version"
  # Keep the last releases' images for going back, and the disk from filling up.
  find releases -name '*.env' -printf '%T@ %p\n' | sort -rn | awk -v keep="$KEEP_RELEASES" 'NR > keep {print $2}' |
    while read -r old; do
      cmp -s "$old" previous.env && continue
      sed -nE 's/^[A-Z]+_IMAGE=//p' "$old" | while read -r image; do
        grep -qF "$image" current.env previous.env 2>/dev/null || docker image rm "$image" >/dev/null 2>&1 || true
      done
      rm -f "$old" "${old%.env}.yml"
    done
  exit 0
fi

say 'the new release is not healthy:'
new ps --all --format 'table {{.Service}}\t{{.Status}}' | sed 's/^/    /' || true
# What the ones that are not healthy said last; all of them when the site as a whole is not right.
unwell=$(new ps --all --format '{{.Service}} {{.Health}}' 2>/dev/null | awk '$2 != "healthy" {print $1}')
for service in ${unwell:-api worker web}; do
  new logs --no-log-prefix --tail 15 "$service" 2>&1 | cut -c1-400 | sed "s/^/    $service: /" || true
done
if [ ! -f current.env ]; then
  record 'failed: first release not healthy'
  cp next.env current.env
  cp next.yml current.yml
  say 'this is the first release here, so there is nothing to go back to; it is left running to look at (./stack.sh ps, ./stack.sh logs)'
  exit 3
fi
say 'putting the previous release back'
if bring_up now; then
  record "rolled back to $(sed -n 's/^RELEASE_VERSION=//p' current.env)"
  say "the previous release $(sed -n 's/^RELEASE_VERSION=//p' current.env) serves again"
  exit 1
fi
record 'ROLL BACK FAILED'
now ps --all | sed 's/^/    /' || true
say 'THE PREVIOUS RELEASE DID NOT COME BACK: look at ./stack.sh ps and ./stack.sh logs now'
exit 3
