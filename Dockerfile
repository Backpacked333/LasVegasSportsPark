# syntax=docker/dockerfile:1.7
#
# Everything a server runs (spec §4.1, §4.12, §5.8, §5.12), in three images built from one commit:
#   (default)            the API, the durable worker and the migration command
#     api     node dist/main.js     (default command; listens on PORT, default 3000)
#     worker  node dist/worker.js   (outbox, inbox, background workers, periodic jobs)
#     migrate node /app/packages/db/dist/cli/migrate.js [--status | --dry-run]
#     setup   node dist/cli/bootstrap.js --help   (once, after the first migrate: the organization,
#             its facility and the first administrator; docs/runbooks/first-run-setup.md)
#   --target web         the built staff site, and the browser app when the build asks for it, behind a
#                        reverse proxy that terminates TLS
#   --target operations  backups, restores and the health watch (PostgreSQL 16, 17 and 18 tools)
# deploy/docker-compose.production.yml runs them on any Linux server with Docker, and
# docs/deploy/production.md describes it. The API image is host-agnostic and configured only by
# environment variables (apps/api/src/kernel/config.ts).
# The build it reports (§5.8 rollback evidence, §6.8 item 11): pass --build-arg SOURCE_COMMIT=<sha>
# (the CI and deploy workflows do) and GET /v1/health and GET /v1/ready answer that commit as
# `version` (apps/api/src/kernel/config.ts `buildVersion`); APP_VERSION names a release instead.

ARG NODE_VERSION=22.24.0
# 2.11 or newer: 2.10 answers 206 instead of 200 for a file with a compressed copy (ADR-013).
ARG PROXY_IMAGE=caddy:2.11-alpine

FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /app

# Install every dependency of the API and the workspace packages it uses, then compile them.
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json tsconfig.build.json ./
# pnpm needs the patches the lockfile names (package.json, pnpm.patchedDependencies).
COPY patches patches
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY apps/api/package.json apps/api/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@sportspark/api..."
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY apps/api apps/api
RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsc -b packages/contracts packages/db apps/api

# Production dependencies only.
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches patches
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY apps/api/package.json apps/api/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@sportspark/api..."

# The staff site. Its settings are fixed when it is built; none of them is a secret (a browser reads
# them). By default it talks to the API on its own origin, as deploy/Caddyfile serves it.
FROM base AS staff
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY patches patches
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY apps/staff/package.json apps/staff/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@sportspark/staff..."
COPY packages/contracts packages/contracts
COPY packages/api-client packages/api-client
COPY apps/staff apps/staff
ARG VITE_API_BASE_URL= VITE_API_SAME_ORIGIN=true VITE_ORGANIZATION_SLUG=
ARG VITE_AUTH_ISSUER= VITE_AUTH_CLIENT_ID= VITE_AUTH_SCOPE= VITE_AUTH_AUDIENCE= VITE_AUTH_BEARER=
# The links behind the customer app (docs/runbooks/app-release.md section 2): the host the links of
# this site name, and what the page behind them and the two files for the phone systems say. The same
# values as the app's own build. Without the identifiers the links open the page and not the app.
ARG VITE_LINK_HOST=
ARG SPORTSPARK_IOS_BUNDLE_ID= SPORTSPARK_APPLE_TEAM_ID=
ARG SPORTSPARK_ANDROID_PACKAGE= SPORTSPARK_ANDROID_CERT_FINGERPRINTS=
ARG SPORTSPARK_IOS_STORE_URL= SPORTSPARK_ANDROID_STORE_URL=
ARG SPORTSPARK_SUPPORT_PHONE= SPORTSPARK_SUPPORT_EMAIL= SPORTSPARK_PRIVACY_URL=
# What the page about deleting an account says; only when the API is set to other values.
ARG IDENTITY_PRIVACY_REQUEST_DAYS= IDENTITY_PAYMENT_RECORDS_KEPT_YEARS= IDENTITY_FORMS_KEPT_UNTIL_AGE=
# Whose sign-in page: the identity provider's (provider), or this site's own (own), which needs the
# provider's public key and the app's client id (docs/deploy/production.md section 3d).
ARG VITE_SIGN_IN_PAGE= VITE_AUTH_PUBLIC_KEY= VITE_AUTH_APP_CLIENT_IDS= VITE_PARK_NAME=
# Only checked here: that sign-in page must know the browser app too.
ARG SPORTSPARK_WEB_CLIENT_ID=
# A protected staging site with the passcode sign-in; or a build that nobody can sign in to (tests).
ARG VITE_STAGING= VITE_ALLOW_NO_SIGN_IN=
RUN pnpm exec tsc -b packages/contracts && pnpm --filter @sportspark/staff build

# The customer app in a browser (ADR-012), served at an address of its own while CUSTOMER_WEB=on. Only a
# build that names the browser app's client id has it; every other one leaves an empty folder. The
# sign-in service, the organization and what the pages say are those of the staff site above.
FROM base AS customer
ARG SPORTSPARK_WEB_CLIENT_ID=
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY patches patches
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY apps/mobile/package.json apps/mobile/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    if [ -n "$SPORTSPARK_WEB_CLIENT_ID" ]; then \
      pnpm install --frozen-lockfile --filter "@sportspark/mobile..."; fi
COPY packages/contracts packages/contracts
COPY packages/api-client packages/api-client
COPY apps/mobile apps/mobile
ARG VITE_ORGANIZATION_SLUG= VITE_AUTH_ISSUER= VITE_AUTH_AUDIENCE= VITE_AUTH_BEARER=
ARG SPORTSPARK_IOS_STORE_URL= SPORTSPARK_ANDROID_STORE_URL=
ARG SPORTSPARK_SUPPORT_PHONE= SPORTSPARK_SUPPORT_EMAIL= SPORTSPARK_SUPPORT_HOURS=
ARG SPORTSPARK_PRIVACY_URL= SPORTSPARK_TERMS_URL=
# What the phone app is built with too, when it is: the same values (docs/runbooks/app-release.md).
ARG SPORTSPARK_AUTH_SCOPE= SPORTSPARK_PLACEMENT_FIELDS= SPORTSPARK_STALE_DATA_THRESHOLD_MINUTES=
RUN mkdir -p /srv/customer && printf '%s' "$SPORTSPARK_WEB_CLIENT_ID" > /srv/customer.client-id && \
    if [ -n "$SPORTSPARK_WEB_CLIENT_ID" ]; then \
      pnpm exec tsc -b packages/contracts && \
      SPORTSPARK_AUTH_CLIENT_ID="$SPORTSPARK_WEB_CLIENT_ID" \
      SPORTSPARK_ORGANIZATION_SLUG="$VITE_ORGANIZATION_SLUG" SPORTSPARK_AUTH_ISSUER="$VITE_AUTH_ISSUER" \
      SPORTSPARK_AUTH_AUDIENCE="$VITE_AUTH_AUDIENCE" SPORTSPARK_AUTH_BEARER="$VITE_AUTH_BEARER" \
      node apps/mobile/scripts/build-browser-app.mjs /srv/customer; fi

FROM ${PROXY_IMAGE} AS web
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.title="sportspark-web" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}"
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY deploy/customer-web /etc/caddy/customer-web
COPY --from=staff /app/apps/staff/dist /srv/staff
# release.sh compares the client id with the API's setting before anything is replaced.
COPY --from=customer /srv/customer.client-id /srv/customer.client-id
COPY --from=customer /srv/customer /srv/customer

# PostgreSQL's own tools must fit the server's major version, so each supported one is carried
# (packages/db/src/pg-tools.ts); the newest also runs the throwaway server a backup is checked in.
FROM postgres:16-bookworm AS postgres16
FROM postgres:17-bookworm AS postgres17
FROM postgres:18-bookworm AS operations
ARG APP_VERSION=
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.title="sportspark-operations" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}"
ENV NODE_ENV=production APP_VERSION=${APP_VERSION} SOURCE_COMMIT=${SOURCE_COMMIT}
COPY --from=postgres16 /usr/lib/postgresql/16/bin/pg_dump /usr/lib/postgresql/16/bin/pg_restore /usr/lib/postgresql/16/bin/psql /usr/lib/postgresql/16/bin/
COPY --from=postgres17 /usr/lib/postgresql/17/bin/pg_dump /usr/lib/postgresql/17/bin/pg_restore /usr/lib/postgresql/17/bin/psql /usr/lib/postgresql/17/bin/
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app/packages/db
COPY --from=prod-deps /app /app
COPY --from=build /app/packages/contracts/dist /app/packages/contracts/dist
COPY --from=build /app/packages/db/dist /app/packages/db/dist
COPY --from=build /app/packages/db/migrations /app/packages/db/migrations
COPY scripts/watch.mjs scripts/check-staff-headers.mjs scripts/check-customer-site.mjs scripts/check-sign-in-provider.mjs /app/scripts/
COPY apps/staff/vercel.json /app/apps/staff/vercel.json
RUN mkdir -p /backups /scratch && chown postgres:postgres /backups /scratch && chmod 700 /backups /scratch
USER postgres
# The base image's entrypoint starts a database server; this image runs one command and ends.
ENTRYPOINT []
CMD ["node", "dist/cli/backup-service.js"]

# The default image: the API and the worker. Keep it last.
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG APP_VERSION=
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.title="sportspark-api" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}"
ENV NODE_ENV=production APP_VERSION=${APP_VERSION} SOURCE_COMMIT=${SOURCE_COMMIT} PORT=3000
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app /app
COPY --from=build --chown=node:node /app/packages/contracts/dist packages/contracts/dist
COPY --from=build --chown=node:node /app/packages/db/dist packages/db/dist
# Read at runtime by the migration CLI and by GET /v1/ready (schema against this build).
COPY --from=build --chown=node:node /app/packages/db/migrations packages/db/migrations
COPY --from=build --chown=node:node /app/apps/api/dist apps/api/dist
WORKDIR /app/apps/api
USER node
EXPOSE 3000
# Liveness for a plain Docker host; orchestrators should probe GET /v1/ready for readiness.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
