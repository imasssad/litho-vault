#!/usr/bin/env bash
# One-time hardening of the production server behind https://lithovault.ai (Ubuntu/Debian).
# Safe to run again.
#
#   ADMIN_SSH_PUBKEY="ssh-ed25519 AAAA… you@laptop" bash harden.sh
#
# What it does:
#   1. Security updates now, and automatic security updates from now on.
#   2. Firewall (ufw): deny incoming except SSH, HTTP, HTTPS and the indexer API port.
#   3. fail2ban for SSH brute force.
#   4. SSH: keys only (only when ADMIN_SSH_PUBKEY is given, so you cannot be locked out),
#      root only with a key, fewer auth tries, no X11 or agent forwarding.
#   5. A non-root "deploy" user (docker group) that owns the app checkout and can pull from
#      GitHub, so CI can stop logging in as root.
#   6. Docker log rotation, so logs cannot fill the disk.
#
# Environment:
#   ADMIN_SSH_PUBKEY   your own public key; required to switch SSH to keys only
#   APP_DIR            default /var/www/litho-vault
#   EXTRA_PORTS        extra TCP ports to keep reachable, space separated
#   FIREWALL_FORCE     "yes" to enable the firewall even if other services listen publicly
set -euo pipefail

APP_DIR="${APP_DIR:-/var/www/litho-vault}"
DEPLOY_USER="deploy"
[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
step() { printf '\n==> %s\n' "$*"; }
SUMMARY=()

# Ports the app publishes, read from the server's .env (defaults as in docker-compose.yml).
# The old path is still tried: that file is not in the repository, so it may not have been moved
# by a deploy yet.
env_value() { grep -hE "^$1=" "$APP_DIR/deploy/production/.env" "$APP_DIR/deploy/staging/.env" 2>/dev/null | tail -1 | cut -d= -f2 || true; }
WEB_PORT="$(env_value WEB_PORT)"; WEB_PORT="${WEB_PORT:-8080}"
INDEXER_PORT="$(env_value INDEXER_PORT)"; INDEXER_PORT="${INDEXER_PORT:-8081}"

step "Packages and security updates"
apt-get update -qq
apt-get install -y -qq ufw fail2ban unattended-upgrades >/dev/null
apt-get upgrade -y -qq -o Dpkg::Options::=--force-confold >/dev/null
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
SUMMARY+=("automatic security updates on")

step "Firewall"
SSH_PORT="$(sshd -T 2>/dev/null | awk '/^port /{print $2; exit}' || true)"; SSH_PORT="${SSH_PORT:-22}"
ALLOWED_PORTS="$SSH_PORT 80 443 $WEB_PORT $INDEXER_PORT ${EXTRA_PORTS:-}"
# Anything else listening on a public address would be cut off by "deny incoming": list it and
# only enable the firewall when there is nothing unexpected (or FIREWALL_FORCE=yes).
UNEXPECTED=""
while read -r addr; do
  port="${addr##*:}"
  case "$addr" in 127.*|"[::1]"*|"::1"*) continue ;; esac
  case " $ALLOWED_PORTS " in *" $port "*) continue ;; esac
  case " $UNEXPECTED " in *" $port "*) continue ;; esac
  UNEXPECTED="$UNEXPECTED $port"
done < <(ss -tlnH | awk '{print $4}')
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw limit "${SSH_PORT}/tcp" >/dev/null
for port in 80 443 "$WEB_PORT" "$INDEXER_PORT" ${EXTRA_PORTS:-}; do ufw allow "${port}/tcp" >/dev/null; done
if [ -n "$UNEXPECTED" ] && [ "${FIREWALL_FORCE:-}" != "yes" ]; then
  SUMMARY+=("FIREWALL NOT ENABLED: other services listen publicly on port(s)${UNEXPECTED}. Add the ones that must stay reachable to EXTRA_PORTS (or FIREWALL_FORCE=yes to block them) and run again")
else
  ufw --force enable >/dev/null
  SUMMARY+=("firewall on: only ${SSH_PORT} (rate limited), 80, 443, ${WEB_PORT}, ${INDEXER_PORT}${EXTRA_PORTS:+, $EXTRA_PORTS} reachable${UNEXPECTED:+; blocked:$UNEXPECTED}")
fi
# Ports published by Docker bypass ufw; only the compose file's ports are published.

step "fail2ban"
cat >/etc/fail2ban/jail.d/sshd.local <<EOF
[sshd]
enabled = true
port = ${SSH_PORT}
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable --now fail2ban >/dev/null 2>&1
systemctl restart fail2ban
SUMMARY+=("fail2ban: 5 failed SSH logins in 10 minutes = 1 hour ban")

step "Deploy user"
if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$DEPLOY_USER"
fi
usermod -aG docker "$DEPLOY_USER"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh"
# Same keys as root: the CI key that logs in, and the read-only GitHub key used for git pull.
for f in /root/.ssh/*; do
  [ -f "$f" ] || continue
  case "$(basename "$f")" in known_hosts.old) continue ;; esac
  install -m 600 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$f" "/home/$DEPLOY_USER/.ssh/$(basename "$f")"
done
if [ -n "${ADMIN_SSH_PUBKEY:-}" ]; then
  for home in /root "/home/$DEPLOY_USER"; do
    grep -qxF "$ADMIN_SSH_PUBKEY" "$home/.ssh/authorized_keys" 2>/dev/null || echo "$ADMIN_SSH_PUBKEY" >>"$home/.ssh/authorized_keys"
  done
  chown "$DEPLOY_USER:$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh/authorized_keys"
  chmod 600 /root/.ssh/authorized_keys "/home/$DEPLOY_USER/.ssh/authorized_keys"
fi
chown -R "$DEPLOY_USER:$DEPLOY_USER" "$APP_DIR"
git config --system --add safe.directory "$APP_DIR" 2>/dev/null || true
if sudo -u "$DEPLOY_USER" -H git -C "$APP_DIR" ls-remote --exit-code origin main >/dev/null 2>&1 \
   && sudo -u "$DEPLOY_USER" -H docker ps >/dev/null 2>&1; then
  DEPLOY_READY=yes
  SUMMARY+=("deploy user ready: set the GitHub variable STAGING_USER=deploy")
else
  DEPLOY_READY=no
  SUMMARY+=("deploy user created, but it cannot pull from GitHub or reach Docker yet: keep STAGING_USER=root for now")
fi

step "SSH"
mkdir -p /etc/ssh/sshd_config.d
{
  echo "# Written by deploy/production/harden.sh"
  echo "PermitRootLogin prohibit-password"
  echo "MaxAuthTries 3"
  echo "LoginGraceTime 30"
  echo "X11Forwarding no"
  echo "AllowAgentForwarding no"
  echo "PermitEmptyPasswords no"
  if [ -n "${ADMIN_SSH_PUBKEY:-}" ]; then
    echo "PasswordAuthentication no"
    echo "KbdInteractiveAuthentication no"
  fi
} >/etc/ssh/sshd_config.d/10-litho-hardening.conf
# Drop-ins are read first-match-wins; make sure ours comes before any cloud-init default.
if sshd -t; then
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
else
  rm -f /etc/ssh/sshd_config.d/10-litho-hardening.conf
  echo "sshd rejected the new settings; left SSH unchanged" >&2
fi
if [ -n "${ADMIN_SSH_PUBKEY:-}" ]; then
  SUMMARY+=("SSH: keys only; your key added for root and deploy; passwords refused")
else
  SUMMARY+=("SSH: root needs a key; PASSWORDS STILL ALLOWED (run again with ADMIN_SSH_PUBKEY to turn them off)")
fi

step "Docker log rotation"
if [ ! -f /etc/docker/daemon.json ]; then
  cat >/etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "5" }
}
EOF
  systemctl restart docker
  SUMMARY+=("docker logs capped at 5 x 20 MB per container (applies as containers are recreated)")
else
  SUMMARY+=("docker daemon.json already exists: left unchanged")
fi

step "Summary"
for line in "${SUMMARY[@]}"; do echo "  - $line"; done
echo "  deploy_ready=${DEPLOY_READY}"
