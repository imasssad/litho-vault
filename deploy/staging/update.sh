#!/usr/bin/env bash
# Updates the staging server: pulls main (fast-forward only), optionally sets values in
# deploy/staging/.env, rebuilds the stack and checks it is healthy.
#
#   update.sh                         pull and rebuild
#   update.sh FACTORY=0x… LENS=0x…    also set these keys in .env first
#   DEPLOY_SHA=<commit> update.sh     move to that commit of main (the one CI tested), not the tip
#
# CI runs it over SSH by piping this file: ssh host "APP_DIR=… bash -s -- KEY=VAL …" < update.sh
set -euo pipefail

APP_DIR="${APP_DIR:-/var/www/litho-vault}"
ENV_FILE="deploy/staging/.env"
COMPOSE=(docker compose -f deploy/staging/docker-compose.yml --env-file "$ENV_FILE")

cd "$APP_DIR"
[ -f "$ENV_FILE" ] || { echo "Missing $APP_DIR/$ENV_FILE (copy deploy/staging/.env.example)"; exit 1; }

echo "==> Pulling main"
git fetch --quiet origin main
TARGET=origin/main
if [ -n "${DEPLOY_SHA:-}" ]; then
  [[ "$DEPLOY_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "DEPLOY_SHA must be a full commit hash" >&2; exit 1; }
  git merge-base --is-ancestor "$DEPLOY_SHA" origin/main || { echo "$DEPLOY_SHA is not on main" >&2; exit 1; }
  TARGET="$DEPLOY_SHA"
fi
if ! git merge --ff-only --quiet "$TARGET"; then
  echo "The server checkout has local commits or changes that are not on main; resolve them by hand." >&2
  git status --short >&2
  exit 1
fi
echo "    now at $(git rev-parse --short HEAD)"

# Only known keys, and only address / number / URL characters, can be written.
ALLOWED="^(FACTORY|LENS|AI_GUARD|RECOVERY_GUARD|FREEZE_GUARD|IMPLEMENTATION|DEPLOY_BLOCK|CHAIN_ID)$"
for kv in "$@"; do
  key="${kv%%=*}"
  value="${kv#*=}"
  [[ "$key" =~ $ALLOWED ]] || { echo "Refusing to set $key" >&2; exit 1; }
  [[ "$value" =~ ^[A-Za-z0-9]+$ ]] || { echo "Refusing value for $key" >&2; exit 1; }
  if grep -q "^$key=" "$ENV_FILE"; then
    sed -i "s|^$key=.*|$key=$value|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$value" >>"$ENV_FILE"
  fi
  echo "    set $key=$value"
done

# Redis needs a password; create a strong one the first time (hex, URL-safe).
if ! grep -qE '^REDIS_PASSWORD=[0-9a-f]{32,}$' "$ENV_FILE"; then
  sed -i '/^REDIS_PASSWORD=/d' "$ENV_FILE"
  printf 'REDIS_PASSWORD=%s\n' "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')" >>"$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "    generated REDIS_PASSWORD"
fi

# Logs can reach CI output: credentials in URLs (user:password@) are masked.
redacted_logs() { "${COMPOSE[@]}" logs --no-color --tail=60 "$@" 2>&1 | sed -E 's#([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@[:space:]]*@#\1[redacted]@#g'; }

echo "==> Rebuilding"
if ! "${COMPOSE[@]}" up -d --build --remove-orphans; then
  echo "The stack did not start; container states and indexer logs:" >&2
  "${COMPOSE[@]}" ps -a >&2 || true
  redacted_logs indexer >&2 || true
  exit 1
fi
docker image prune -f >/dev/null

echo "==> Health"
# Keys may be missing from .env (compose defaults apply): a failed grep must not end the script.
WEB_PORT="$(grep -E '^WEB_PORT=' "$ENV_FILE" | tail -1 | cut -d= -f2 || true)"
INDEXER_PORT="$(grep -E '^INDEXER_PORT=' "$ENV_FILE" | tail -1 | cut -d= -f2 || true)"
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${INDEXER_PORT:-8081}/health" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:${WEB_PORT:-8080}/" -o /dev/null 2>&1; then
    echo "    web and indexer are up"
    "${COMPOSE[@]}" ps
    exit 0
  fi
  sleep 2
done
echo "Services did not become healthy; recent logs:" >&2
"${COMPOSE[@]}" ps >&2
redacted_logs web indexer >&2
exit 1
