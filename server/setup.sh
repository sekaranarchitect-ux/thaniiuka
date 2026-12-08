#!/usr/bin/env bash
# One-time setup of the rain paper bot on a fresh Ubuntu server (DigitalOcean Droplet).
# Paper trading only: the bot never places a real order.
set -euo pipefail
REPO="sekaranarchitect-ux/thaniiuka"
echo "== Rain paper bot: server setup =="
read -rp "GitHub token (starts with github_pat_; it will not be shown on screen after this): " -s GHTOKEN; echo
read -rp "ntfy topic for bot messages (e.g. thaniiruka-bot): " NTFY
[ -n "$GHTOKEN" ] || { echo "No token entered"; exit 1; }

echo "== Installing Node.js 22 and git =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates python3-netcdf4 >/dev/null
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
apt-get install -y -qq nodejs >/dev/null
node --version

echo "== Creating the bot user and downloading the bot =="
id rainbot >/dev/null 2>&1 || useradd -m -s /bin/bash rainbot
sudo -u rainbot git config --global user.name "rain-paper-bot"
sudo -u rainbot git config --global user.email "rain-paper-bot@users.noreply.github.com"
sudo -u rainbot git config --global credential.helper store
printf 'https://x-access-token:%s@github.com\n' "$GHTOKEN" > /home/rainbot/.git-credentials
chown rainbot:rainbot /home/rainbot/.git-credentials; chmod 600 /home/rainbot/.git-credentials
[ -d /home/rainbot/bot/.git ] || sudo -u rainbot git clone -q "https://github.com/$REPO.git" /home/rainbot/bot

echo "== Saving settings =="
printf 'NTFY_TOPIC=%s\nBOT_INTERVAL_SECONDS=60\nBOT_PUSH_MINUTES=5\n' "$NTFY" > /etc/rainbot.env
chmod 600 /etc/rainbot.env

echo "== Starting the bot as a service (restarts by itself, survives reboots) =="
cat > /etc/systemd/system/rainbot.service <<UNIT
[Unit]
Description=Rain paper bot (paper trading only)
After=network-online.target
Wants=network-online.target

[Service]
User=rainbot
WorkingDirectory=/home/rainbot/bot
EnvironmentFile=/etc/rainbot.env
ExecStart=/bin/bash /home/rainbot/bot/server/loop.sh
Restart=always
RestartSec=20

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now rainbot
sleep 5
systemctl --no-pager --lines=0 status rainbot | head -5
echo
echo "== Done. The bot now runs every minute. =="
echo "See it working:   journalctl -u rainbot -f      (press Ctrl+C to stop watching)"
