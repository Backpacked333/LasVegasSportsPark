#!/usr/bin/env bash
# docker compose with this server's settings (docs/deploy/production.md).
#
#   ./stack.sh ps                         what runs, and whether it is healthy
#   ./stack.sh logs -f --tail 100 api     what the API says
#   ./stack.sh restart worker
#   ./stack.sh run --rm backup node dist/cli/backup-service.js --once
#
# Settings come from .env.production beside this file (.env.staging on a staging server, or the
# file ENV_FILE names) and the running release from current.env and current.yml, which release.sh
# writes.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

if [ -z "${ENV_FILE:-}" ]; then
  if [ -f .env.production ]; then ENV_FILE=.env.production; else ENV_FILE=.env.staging; fi
fi
RELEASE_FILE=${RELEASE_FILE:-current.env}
if [ ! -f "$ENV_FILE" ]; then
  echo "No environment file: copy .env.production.example to .env.production and fill it in." >&2
  exit 2
fi
if [ ! -f "$RELEASE_FILE" ]; then
  echo "No release has been installed here yet: run ./release.sh <release file> first." >&2
  exit 2
fi

# One setting, exactly as written: the last KEY=value line. The file is never sourced, so nothing
# in it runs and a $ in a password stays a $.
setting() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

export ENV_FILE
for name in SITE_ADDRESS CUSTOMER_WEB CUSTOMER_WEB_ORIGIN ACME_EMAIL STACK_NAME HTTP_PORT HTTPS_PORT TRUST_PROXY METRICS_TOKEN \
  WORKER_STATEMENT_TIMEOUT_MS BACKUP_HOST_DIR BACKUP_CHECK_SPACE WATCH_NAME WATCH_EVERY_SECONDS \
  ALERT_WEBHOOK_URL ALERT_WEBHOOK_FORMAT ALERT_SMTP_URL ALERT_EMAIL_FROM ALERT_EMAIL_TO; do
  value=$(setting "$name")
  if [ -n "$value" ]; then export "$name=$value"; else unset "$name"; fi
done
# The first address without its scheme, port and path: the name the site is known by.
SITE_HOST=${SITE_ADDRESS:-}
SITE_HOST=${SITE_HOST%%,*}
SITE_HOST=${SITE_HOST#*://}
SITE_HOST=${SITE_HOST%%/*}
SITE_HOST=${SITE_HOST%%:*}
export SITE_HOST=${SITE_HOST// /}
# The browser app's address without its scheme; empty while there is none.
CUSTOMER_WEB_HOST=${CUSTOMER_WEB_ORIGIN:-}
export CUSTOMER_WEB_HOST=${CUSTOMER_WEB_HOST#https://}

# The compose file the release came with; a newer one may already lie here for the next release.
compose=${RELEASE_FILE%.env}.yml
[ -f "$compose" ] || compose=docker-compose.production.yml
files=(--file "$compose")
# A server's own additions, if it needs any (docs/deploy/production.md).
if [ -f docker-compose.override.yml ]; then files+=(--file docker-compose.override.yml); fi
exec docker compose --env-file "$RELEASE_FILE" "${files[@]}" "$@"
