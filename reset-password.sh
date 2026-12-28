#!/bin/sh
# A new password for somebody who cannot sign in to the administration. Broadcasting is not touched.
#   sudo ./reset-password.sh                    lists the administrators
#   sudo ./reset-password.sh NAME               sets a temporary password and switches two-factor authentication off
#   sudo ./reset-password.sh NAME --keep-2fa    leaves two-factor authentication on
set -eu
cd "$(dirname "$0")"
[ -f .env ] || { echo "ORCA STREAM is not installed here. Run this in its folder, usually /opt/orca"; exit 1; }
[ -n "$(docker compose ps -q --status running api 2>/dev/null)" ] || { echo "The administration is not running. Start it with: docker compose up -d api"; exit 1; }
exec docker compose exec -T api node --disable-warning=ExperimentalWarning src/reset-password.ts "$@"
