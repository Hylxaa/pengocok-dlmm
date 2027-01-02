#!/bin/bash
# Pulse LP multi-user cutover. Idempotent-ish; stops on the first error.
# Rollback: bash deploy/rollback-multiuser.sh (restores the single-user pulse-lp.service).
set -euo pipefail
ADMIN=$(grep -oP '^TELEGRAM_CHAT_ID=\K[0-9]+' /etc/pulse-lp/pulse.env)
[[ "$ADMIN" =~ ^[1-9][0-9]{4,14}$ ]] || { echo "admin id not found"; exit 1; }
TS=$(TZ=Asia/Jakarta date +%Y%m%d_%H%M%S)
BK=${BACKUP_DIR:-/var/backups/pulse-lp}/multiuser_cutover_${TS}
mkdir -p "$BK"

echo "== backup"
cp -a /var/lib/pulse-lp "$BK/var-lib-pulse-lp"
cp -a /etc/pulse-lp "$BK/etc-pulse-lp"
cp /etc/systemd/system/pulse-lp.service "$BK/"
echo "backup: $BK"

echo "== stop single-user bot"
systemctl stop pulse-lp
systemctl disable pulse-lp

echo "== env files"
# gateway: token + admin id only (new bot token from /etc/pulse-lp/newbot.token when present)
( umask 077
  if [ -s /etc/pulse-lp/newbot.token ]; then
    printf 'TELEGRAM_BOT_TOKEN=%s\n' "$(tr -d '[:space:]' < /etc/pulse-lp/newbot.token)" > /etc/pulse-lp/gateway.env
  else
    grep -E '^TELEGRAM_BOT_TOKEN=' /etc/pulse-lp/pulse.env > /etc/pulse-lp/gateway.env
  fi
  grep -E '^TELEGRAM_CHAT_ID=' /etc/pulse-lp/pulse.env >> /etc/pulse-lp/gateway.env )
# admin worker: everything except the Telegram token / allow-lists (the worker gets its own key)
( umask 077; grep -vE '^(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|TELEGRAM_ALLOWED_USER_IDS|TELEGRAM_USER_IDS)=' /etc/pulse-lp/pulse.env > /etc/pulse-lp/user-$ADMIN.env
  echo "PULSE_ADMIN=1" >> /etc/pulse-lp/user-$ADMIN.env )
chmod 600 /etc/pulse-lp/gateway.env /etc/pulse-lp/user-$ADMIN.env

echo "== admin data -> worker state dir"
mkdir -p /var/lib/private/pulse-lp-users
chmod 700 /var/lib/private
chmod 755 /var/lib/private/pulse-lp-users
DEST=/var/lib/private/pulse-lp-users/$ADMIN
rm -rf "$DEST"
cp -a /var/lib/pulse-lp "$DEST"
rm -rf "$DEST/logs"
# ownership is fixed by systemd (DynamicUser chowns the state dir on first start)

echo "== units"
install -m 644 /opt/pulse-lp/deploy/systemd/pulse-lp-gw.service /etc/systemd/system/
install -m 644 "/opt/pulse-lp/deploy/systemd/pulse-lp-user@.service" /etc/systemd/system/
sed "s/ADMIN_ID/$ADMIN/g" /opt/pulse-lp/deploy/systemd/pulse-lp-reconcile.path > /etc/systemd/system/pulse-lp-reconcile.path && chmod 644 /etc/systemd/system/pulse-lp-reconcile.path
install -m 644 /opt/pulse-lp/deploy/systemd/pulse-lp-reconcile.service /etc/systemd/system/
systemctl daemon-reload

echo "== start gateway"
systemctl enable --now pulse-lp-gw.service
for i in $(seq 1 20); do [ -S /run/pulse-lp-gw/gw.sock ] && break; sleep 1; done
[ -S /run/pulse-lp-gw/gw.sock ] || { echo "gateway socket missing"; journalctl -u pulse-lp-gw -n 20 --no-pager; exit 1; }

echo "== workers"
systemctl enable --now pulse-lp-reconcile.path
systemctl start pulse-lp-reconcile.service
sleep 20
systemctl --no-pager --plain list-units 'pulse-lp*' | head
echo "backup: $BK"
