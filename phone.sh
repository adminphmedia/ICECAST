#!/bin/sh
# Listening to stations by phone.
#   ./phone.sh on    installs the telephone part and starts it
#   ./phone.sh off   stops it
set -eu
cd "$(dirname "$0")"
[ -f .env ] || { echo "ORCA STREAM is not installed here yet. Run ./install.sh"; exit 1; }
set_() { if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi; }
case "${1:-}" in
  on) set_ ORCA_PHONE 1; docker compose --profile web --profile phone build --quiet phone; docker compose --profile phone up -d --no-deps phone
    echo "The telephone part is running. Enter the access from your operator in the administration: Listening by phone."
    echo "Open in the firewall for the addresses of the operator only: UDP 5060 and UDP 10000-10199.";;
  off) set_ ORCA_PHONE 0; docker compose --profile phone rm -sf phone; echo "The telephone part is off.";;
  *) echo "Usage: ./phone.sh on | off"; exit 1;;
esac
