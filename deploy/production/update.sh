#!/usr/bin/env bash
# Updates the production server (lithovault.ai, mainnet chain 9005): pulls main (fast-forward
# only), optionally sets values in deploy/production/.env, rebuilds the stack and checks it is
# healthy.
#
#   update.sh                         pull and rebuild
#   update.sh FACTORY=0x… LENS=0x…    also set these keys in .env first
#   DEPLOY_SHA=<commit> update.sh     move to that commit of main (the one CI tested), not the tip
#
# CI runs it over SSH by piping this file: ssh host "APP_DIR=… bash -s -- KEY=VAL …" < update.sh
set -euo pipefail

# CI pipes this script to `bash -s` over SSH: the braces make bash read all of it before running
# any of it, so no command that reads stdin can swallow the rest of the script.
{

APP_DIR="${APP_DIR:-/var/www/litho-vault}"
ENV_FILE="deploy/production/.env"
COMPOSE=(docker compose -f deploy/production/docker-compose.yml --env-file "$ENV_FILE")

cd "$APP_DIR"

# This directory used to be called "staging", although it has always deployed the production site
# against mainnet. The .env holding this server's settings is deliberately not in the repository,
# so it is still sitting at the old path after the rename: move it rather than failing. Safe to
# run forever — after the first deploy there is nothing at the old path to move.
if [ ! -f "$ENV_FILE" ] && [ -f deploy/staging/.env ]; then
  echo "==> Carrying deploy/staging/.env over to $ENV_FILE (the directory was renamed)"
  mkdir -p deploy/production
  mv deploy/staging/.env "$ENV_FILE"
fi
[ -f "$ENV_FILE" ] || { echo "Missing $APP_DIR/$ENV_FILE (copy deploy/production/.env.example)"; exit 1; }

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
set_env() {
  local key="${1%%=*}" value="${1#*=}"
  [[ "$key" =~ $ALLOWED ]] || { echo "Refusing to set $key" >&2; exit 1; }
  [[ "$value" =~ ^[A-Za-z0-9]+$ ]] || { echo "Refusing value for $key" >&2; exit 1; }
  if grep -q "^$key=" "$ENV_FILE"; then
    sed -i "s|^$key=.*|$key=$value|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$value" >>"$ENV_FILE"
  fi
  echo "    set $key=$value"
}
for kv in "$@"; do set_env "$kv"; done

# Placeholder contract addresses (0x000…0001-style, used before the contracts existed) are not
# deployments: clear them, so the apps say "not deployed yet" instead of listing fake contracts.
for key in FACTORY LENS AI_GUARD RECOVERY_GUARD FREEZE_GUARD IMPLEMENTATION; do
  if grep -qiE "^$key=0x0{36}[0-9a-f]{4}$" "$ENV_FILE"; then
    sed -i "s|^$key=.*|$key=|" "$ENV_FILE"
    echo "    cleared placeholder $key"
  fi
done

# A deployment record committed for this chain (deployments/<network>-<chainId>.json, written by
# the deploy workflow) fills in the contract addresses while .env has none: publishing the record
# is enough to bring the apps and the indexer up on the deployed contracts.
CHAIN="$(grep -E '^CHAIN_ID=' "$ENV_FILE" | tail -1 | cut -d= -f2 || true)"
RECORD="$(ls deployments/*-"${CHAIN:-9005}".json 2>/dev/null | head -1 || true)"
if [ -n "$RECORD" ] && ! grep -qE '^FACTORY=0x[0-9a-fA-F]{40}$' "$ENV_FILE"; then
  echo "    contract addresses from $RECORD"
  command -v python3 >/dev/null || { echo "python3 is needed to read $RECORD" >&2; exit 1; }
  values="$(python3 - "$RECORD" "${CHAIN:-9005}" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
if str(r["chainId"]) != sys.argv[2]:
    sys.exit(f"{sys.argv[1]} is for chain {r['chainId']}, not {sys.argv[2]}")
c = r["contracts"]
kv = {"FACTORY": c["factory"], "LENS": c["lens"], "AI_GUARD": c["aiGuard"], "RECOVERY_GUARD": c["recoveryGuard"], "IMPLEMENTATION": c["implementation"]}
if "freezeGuard" in c:
    kv["FREEZE_GUARD"] = c["freezeGuard"]
for k, v in kv.items():
    print(f"{k}={v['address']}")
print(f"DEPLOY_BLOCK={int(r['deployBlock'])}")
PY
)"
  for kv in $values; do set_env "$kv"; done
fi

# The proxy serves the indexer API under /indexer on the app's own origin (http on the IP, https
# on SITE_DOMAIN), so the app is built to call it there.
if ! grep -qE '^PUBLIC_INDEXER_URL=/indexer$' "$ENV_FILE"; then
  sed -i '/^PUBLIC_INDEXER_URL=/d' "$ENV_FILE"
  printf 'PUBLIC_INDEXER_URL=/indexer\n' >>"$ENV_FILE"
  echo "    set PUBLIC_INDEXER_URL=/indexer"
fi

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

# The Caddyfile is a bind mount: a pulled change replaces the file, which a running container keeps
# not seeing. Recreate the proxy whenever the config it runs differs from the checkout.
running="$( ("${COMPOSE[@]}" exec -T proxy sha256sum /etc/caddy/Caddyfile </dev/null 2>/dev/null || true) | cut -d' ' -f1)"
wanted="$(sha256sum deploy/production/Caddyfile | cut -d' ' -f1)"
if [ "$running" != "$wanted" ]; then
  echo "    proxy config changed: recreating the proxy"
  "${COMPOSE[@]}" up -d --force-recreate --no-deps proxy
fi

# The domain is read here rather than further down: since LV-07 the proxy refuses to serve the
# app or the indexer over plaintext http, so the only path that reaches them is the https vhost,
# and that is what health has to be measured on. Probing http://127.0.0.1/ now gets the
# HTTPS-only notice (403) and would never pass.
DOMAIN="$(grep -E '^SITE_DOMAIN=' "$ENV_FILE" | tail -1 | cut -d= -f2 || true)"
DOMAIN="${DOMAIN:-lithovault.ai}"

# Through the proxy on loopback, with the domain's name so the request lands on the https vhost
# rather than the catch-all. -k because what is being checked here is that the proxy routes to web
# and to the indexer, not that the certificate is publicly trusted; the DNS and certificate check
# further down is the one that reports on that, and is allowed to fail.
proxied() {
  curl -fsS --max-time 10 -k --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN$1"
}

echo "==> Health (through the proxy, https://$DOMAIN on this host)"
healthy=false
for i in $(seq 1 30); do
  if proxied /indexer/health >/dev/null 2>&1 && proxied / >/dev/null 2>&1; then
    healthy=true
    break
  fi
  sleep 2
done
if [ "$healthy" != true ]; then
  echo "Services did not become healthy; recent logs:" >&2
  # Distinguish "the proxy is down" from "the proxy is up but has no certificate yet": on a new
  # server the second is the expected state until ACME succeeds, and it is the reason health
  # cannot be read over plaintext any more.
  if curl -sS --max-time 10 -o /dev/null "http://127.0.0.1/" 2>/dev/null; then
    echo "The proxy answers on :80 (the HTTPS-only notice), so it is running but https://$DOMAIN did not serve on this host." >&2
    echo "On a server whose certificate has not been issued yet, point DNS at it and re-run." >&2
  fi
  "${COMPOSE[@]}" ps >&2
  redacted_logs proxy web indexer >&2
  exit 1
fi
echo "    web and indexer are up: $(proxied /indexer/health)"
"${COMPOSE[@]}" ps

# Report whether the domain is live. Not an error when it is not: the IP keeps working, and the
# proxy obtains the certificate by itself once the DNS points here.
# (getent exits 2 for a name without records; with pipefail that must not end the script.)
SERVER_IP="$( (ip -4 route get 1.1.1.1 2>/dev/null || true) | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')"
DNS_IPS="$( (getent ahostsv4 "$DOMAIN" 2>/dev/null || true) | awk '{print $1}' | sort -u | tr '\n' ' ' | sed 's/ $//')"
echo "==> https://$DOMAIN"
if curl -fsS --max-time 10 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/indexer/health" -o /dev/null 2>/dev/null; then
  echo "    live: valid certificate, app and API answer (DNS: ${DNS_IPS:-none})"
elif [ -z "$DNS_IPS" ]; then
  echo "    not live yet: $DOMAIN has no A record. Add: $DOMAIN A ${SERVER_IP:-<the server IP>} (and www CNAME $DOMAIN)"
elif [ -n "$SERVER_IP" ] && ! printf ' %s ' "$DNS_IPS" | grep -q " $SERVER_IP "; then
  echo "    not live yet: $DOMAIN resolves to $DNS_IPS, not to this server ($SERVER_IP). Point its A record here, or, behind a CDN such as Cloudflare, set the CDN's origin to $SERVER_IP"
else
  echo "    not live yet: DNS gives $DNS_IPS (this server: ${SERVER_IP:-unknown}); no valid certificate yet. Recent proxy log:"
  redacted_logs proxy | tail -15
fi
exit 0
}
