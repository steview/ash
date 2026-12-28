#!/bin/bash
# Sets up a fresh Ubuntu 24.04 server to run `ash serve` behind Caddy.
# Run as root, once, with the server's public host name:
#   sudo bash setup.sh 203.0.113.7.sslip.io
# Safe to run again. It doesn't touch /etc/ash/env once it exists.
set -euo pipefail

host="${1:?usage: setup.sh <public host name, such as 203.0.113.7.sslip.io>}"
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y ca-certificates curl gnupg git rsync docker.io iptables-persistent

# Node 22, from NodeSource.
if ! node --version 2>/dev/null | grep -q '^v22\.'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
corepack enable

# Caddy, from its own apt repository.
if ! command -v caddy >/dev/null; then
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi

# Some cloud images (Oracle's among them) reject new connections except SSH in iptables,
# even when the cloud's own firewall allows them. Let web traffic through for Caddy.
for port in 80 443; do
  iptables -C INPUT -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null \
    || iptables -I INPUT 1 -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT
done
netfilter-persistent save

# The ash user runs the control plane and its worker containers.
id ash >/dev/null 2>&1 || useradd --system --create-home --home-dir /srv/ash --shell /bin/bash ash
usermod -aG docker ash
install -d -o ash -g ash /srv/ash /srv/ash/app
sudo -u ash git config --global user.name "Ash"
sudo -u ash git config --global user.email "ash@localhost"

# Secrets, by name. Fill them in by hand: this script never writes a value.
install -d -m 750 -o root -g ash /etc/ash
if [ ! -f /etc/ash/env ]; then
  install -m 640 -o root -g ash /dev/null /etc/ash/env
  cat > /etc/ash/env <<'ENV'
# Read by the ash service. Fill in the values, then: sudo systemctl restart ash
CLAUDE_CODE_OAUTH_TOKEN=
ASH_GITHUB_APP_ID=
ASH_GITHUB_APP_PRIVATE_KEY_FILE=/etc/ash/github-app.pem
ASH_WEBHOOK_SECRET=
# What to watch: one or more projects, each after --repo.
ASH_SERVE_ARGS=--repo owner/repo
ENV
fi

cat > /etc/caddy/Caddyfile <<CADDY
$host {
	reverse_proxy 127.0.0.1:8080
}
CADDY
systemctl reload caddy || systemctl restart caddy

install -m 644 "$(dirname "$0")/ash.service" /etc/systemd/system/ash.service
systemctl daemon-reload
systemctl enable ash

echo "Set up. Next: copy Ash into /srv/ash/app, fill in /etc/ash/env and /etc/ash/github-app.pem, then: sudo systemctl start ash"
echo "Webhook URL for the GitHub App: https://$host/"
