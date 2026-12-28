#!/bin/sh
# A test environment next to the real one on the same server: its own database, stations, passwords and ports.
#   ./install-test.sh [test.example.org] [address of the administration]   installs it or updates it to the newest release
#   ./install-test.sh --remove                                             deletes it with everything in it
# Nothing is sent out of it: no e-mails, messages, publishing or orders. The real installation is not touched.
set -eu
cd "$(dirname "$0")"; REAL="$(pwd)"; T="${ORCA_TEST_DIR:-$REAL-test}"
[ -d .git ] || { echo "This folder was not created with git clone."; exit 1; }
[ -f .env ] || { echo "Install the real environment first: ./install.sh"; exit 1; }
reload() { docker compose --profile web restart web >/dev/null 2>&1 || true; }
if [ "${1:-}" = --remove ]; then
  [ -f "$T/compose.test.yaml" ] && [ -f "$T/.env" ] || { echo "There is no test environment in $T"; exit 1; }
  (cd "$T" && docker compose --env-file .env -f compose.test.yaml down -v)
  rm -f state/sites/test.caddy; reload; echo "The test environment is stopped and its data deleted. The folder $T can be removed."; exit 0
fi
case "${1:-}" in *[!a-zA-Z0-9.-]*) echo "Enter only the name, for example test.example.org"; exit 1;; esac
rnd() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
if [ -d "$T/.git" ]; then (cd "$T" && git fetch -q origin && git checkout -q --detach origin/stable); else git clone -q "$REAL" "$T"; (cd "$T" && git remote set-url origin "$(git -C "$REAL" remote get-url origin)"); fi
[ "$(git config core.sshCommand || true)" = "" ] || git -C "$T" config core.sshCommand "$(git config core.sshCommand)"
cd "$T"; umask 077; mkdir -p state archive; chmod 755 state
get() { sed -n "s/^$1=//p" .env | head -1; }
set_() { if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi; }
[ -f .env ] || cp .env.example .env
for k in ORCA_MASTER_KEY DB_PASSWORD ORCA_NODE_TOKEN ORCA_SETUP_TOKEN; do [ -n "$(get $k)" ] || set_ $k "$(rnd)"; done
[ -z "${1:-}" ] || set_ ORCA_DOMAIN "$1"
[ -n "$(get CORS_ORIGINS)" ] || set_ CORS_ORIGINS "${2:-$(sed -n 's/^CORS_ORIGINS=//p' "$REAL/.env" | head -1)}"
[ -z "${2:-}" ] || set_ CORS_ORIGINS "$2"
D="$(get ORCA_DOMAIN)"; if [ -n "$D" ]; then set_ PUBLIC_URL "https://$D"; else set_ PUBLIC_URL "http://localhost:18081"; fi
dc() { docker compose --env-file .env -f compose.test.yaml "$@"; }
echo "Building..."
dc build --quiet; dc up -d --remove-orphans
i=0; until curl -fs -o /dev/null http://127.0.0.1:18081/api/v1/health; do i=$((i+1)); [ $i -lt 60 ] || { echo "The API did not start:"; dc logs --tail 30 api; exit 1; }; sleep 2; done
if [ -n "$D" ]; then
  mkdir -p "$REAL/state/sites"; printf '%s {\n\treverse_proxy 127.0.0.1:18081 {\n\t\tflush_interval -1\n\t}\n}\n' "$D" > "$REAL/state/sites/test.caddy"; chmod 755 "$REAL/state/sites"; chmod 644 "$REAL/state/sites/test.caddy"
  cd "$REAL"; reload; cd "$T"
fi
echo; echo "The test environment is running at $(get PUBLIC_URL)"
echo "One-time code for the first sign-in: $(get ORCA_SETUP_TOKEN)"
echo "Studios of the test environment connect to port $(get ORCA_TEST_STUDIO_PORT | grep . || echo 18000)."
echo "Then enter the address and an API key of the real environment in it: Test environment, Connect production."
