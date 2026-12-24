#!/usr/bin/env bash
# Prepares `ssh server` for the deploy workflow from the secrets of its GitHub environment
# (DEPLOY_HOST, DEPLOY_USER, DEPLOY_KEY, DEPLOY_HOST_KEY; DEPLOY_PORT is optional). It stops with
# what is missing instead of failing half-way, and never trusts a server it does not know.
set -euo pipefail
environment=${1:?usage: connect.sh <environment>}
missing=()
for name in DEPLOY_HOST DEPLOY_USER DEPLOY_KEY DEPLOY_HOST_KEY; do
  [ -n "${!name:-}" ] || missing+=("$name")
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "::error::Nothing was deployed: the GitHub environment \"$environment\" has no secret ${missing[*]}. Repository settings, Environments, $environment, Add secret; docs/deploy/production.md section 2 says what each one holds."
  exit 1
fi
install -m 700 -d ~/.ssh
(
  umask 077
  printf '%s\n' "$DEPLOY_KEY" | tr -d '\r' >~/.ssh/deploy_key
  # The line of `ssh-keyscan -t ed25519 <host>`, or only its key part.
  awk -v host="$DEPLOY_HOST" -v port="${DEPLOY_PORT:-22}" '
    BEGIN {name = port == 22 ? host : "[" host "]:" port}
    /^(#|$)/ {next}
    {for (i = 1; i < NF; i++) if ($i ~ /^(ssh-|ecdsa-|sk-)/) {print name, $i, $(i + 1); next}}
  ' <<<"$DEPLOY_HOST_KEY" >~/.ssh/deploy_known_hosts
  cat >~/.ssh/config <<CONFIG
Host server
  HostName $DEPLOY_HOST
  User $DEPLOY_USER
  Port ${DEPLOY_PORT:-22}
  IdentityFile ~/.ssh/deploy_key
  IdentitiesOnly yes
  UserKnownHostsFile ~/.ssh/deploy_known_hosts
  StrictHostKeyChecking yes
  ServerAliveInterval 30
  BatchMode yes
CONFIG
)
if [ ! -s ~/.ssh/deploy_known_hosts ]; then
  echo "::error::DEPLOY_HOST_KEY holds no host key: it is one line of \"ssh-keyscan -t ed25519 <host>\"."
  exit 1
fi
if ! ssh server true; then
  echo "::error::The server did not accept the connection: check DEPLOY_HOST, DEPLOY_USER, that the public half of DEPLOY_KEY is in the user's authorized_keys, and DEPLOY_HOST_KEY."
  exit 1
fi
echo "connected to the $environment server"
