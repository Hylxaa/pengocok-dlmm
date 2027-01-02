#!/bin/bash
# Back to the single-user pulse-lp.service. Keeps the multi-user data dirs (nothing deleted).
set -euo pipefail
systemctl disable --now pulse-lp-reconcile.path 2>/dev/null || true
for u in $(systemctl list-units --all --plain --no-legend 'pulse-lp-user@*.service' | awk '{print $1}'); do
  systemctl disable --now "$u" || true
done
systemctl disable --now pulse-lp-gw.service 2>/dev/null || true
ADMIN=$(grep -oP '^TELEGRAM_CHAT_ID=\K[0-9]+' /etc/pulse-lp/pulse.env)
SRC=/var/lib/private/pulse-lp-users/$ADMIN
if [ -d "$SRC" ]; then
  # carry back what the admin worker changed while multi-user was live
  rsync -a --exclude logs --exclude .config "$SRC/" /var/lib/pulse-lp/
  chown -R pulse-lp:pulse-lp /var/lib/pulse-lp
  sed -i '/^PULSE_ADMIN=/d' /var/lib/pulse-lp/*.env 2>/dev/null || true
fi
systemctl enable --now pulse-lp.service
sleep 10
systemctl is-active pulse-lp
