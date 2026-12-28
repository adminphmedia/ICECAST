#!/bin/sh
# Installs ORCA STREAM on a Linux server with Docker, or changes its domain. A newer version is installed with ./update.sh
# Usage: ./install.sh stream.example.org https://my-app.lovable.app
set -eu
cd "$(dirname "$0")"
docker compose version >/dev/null 2>&1 || { echo "Docker with the compose plugin is missing. Install it: https://docs.docker.com/engine/install/"; exit 1; }
rnd() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
get() { sed -n "s/^$1=//p" .env | head -1; }
set_() { if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi; }

mkdir -p state
umask 077
[ -f .env ] || cp .env.example .env
chmod 600 .env
for k in ORCA_MASTER_KEY DB_PASSWORD ORCA_NODE_TOKEN ORCA_SETUP_TOKEN; do [ -n "$(get $k)" ] || set_ $k "$(rnd)"; done
if [ -n "${1:-}" ]; then
  case "$1" in *[!a-zA-Z0-9.-]*) echo "Enter only the name of the server, for example stream.example.org"; exit 1;; esac
  set_ ORCA_DOMAIN "$1"
fi
U="$(get ORCA_UI_DOMAIN)"; case "$U" in ""|http:*) ;; *) U="https://$U";; esac
[ -z "${2:-}" ] || set_ CORS_ORIGINS "${U:+$U,}$2"
D="$(get ORCA_DOMAIN)"
if [ -n "$D" ]; then set_ SITE "$D"; set_ PUBLIC_URL "https://$D"; else set_ SITE "http://localhost:8081"; set_ PUBLIC_URL "http://localhost:8081"; fi

sh deploy/prepare.sh
echo "Building, the first time takes several minutes..."
P="$([ "$(get ORCA_PHONE)" = 1 ] && echo "--profile phone" || true)"
docker compose --profile web $P build --quiet
docker compose --profile web $P up -d --remove-orphans
i=0; until docker compose exec -T api node -e "fetch('http://127.0.0.1:8080/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; do i=$((i+1)); [ $i -lt 60 ] || { echo "The API did not start:"; docker compose logs --tail 30 api; exit 1; }; sleep 2; done

# Once a day the server finds out whether a newer version exists. It only looks; updating is up to you.
if [ -d .git ] && [ -d /etc/cron.daily ] && [ -w /etc/cron.daily ]; then
  printf '#!/bin/sh\n"%s/update.sh" --check >/dev/null 2>&1 || true\n' "$(pwd)" > /etc/cron.daily/orca-update-check; chmod 755 /etc/cron.daily/orca-update-check
fi

echo
echo "ORCA STREAM is running at $(get PUBLIC_URL)"
echo "API address for the administration (VITE_API_URL): $(get PUBLIC_URL)"
echo "One-time code for the first sign-in: $(get ORCA_SETUP_TOKEN)"
echo "Keep a copy of the file .env in a safe place: backups cannot be read without it."
echo "Open in the firewall: 80 and 443 (listeners, administration) and 8000 (studio encoders)."
