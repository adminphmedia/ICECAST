#!/bin/sh
# Called by install.sh and update.sh: things outside the containers.
cd "$(dirname "$0")/.." || exit 0
DIR="$(pwd)"
COPIES="$(sed -n 's/^ORCA_BACKUP_COPY_DIR=//p' .env 2>/dev/null | head -1)"; COPIES="${COPIES:-./backup-copy}"
mkdir -p state "$COPIES"; chmod 755 state
# The administration runs under this number inside its container. A network disk may refuse; the administration then says so.
[ "$(id -u)" != 0 ] || chown 10001:10001 "$COPIES" 2>/dev/null || true
if [ -d /etc/cron.d ] && [ -w /etc/cron.d ]; then
  printf '*/5 * * * * root sh "%s/deploy/host-check.sh" >/dev/null 2>&1\n' "$DIR" > /etc/cron.d/orca-host-check; chmod 644 /etc/cron.d/orca-host-check
fi
sh deploy/host-check.sh || true
