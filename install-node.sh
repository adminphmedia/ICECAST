#!/bin/sh
# An additional broadcasting server.
#   ./install-node.sh <address of the administration> <one-time code> [public name of this server]   installs it
#   ./install-node.sh                                                                                 updates it to the newest release
# The administration shows the first command filled in: Icecast servers, Add a server.
set -eu
cd "$(dirname "$0")"
docker compose version >/dev/null 2>&1 || { echo "Docker with the compose plugin is missing. Install it: https://docs.docker.com/engine/install/"; exit 1; }
umask 077
if [ $# -ge 2 ]; then
  case "${3:-}" in *[!a-zA-Z0-9.-]*) echo "Enter only the name of the server, for example stream2.example.org"; exit 1;; esac
  printf 'ORCA_API_URL=%s\nORCA_ENROLL_CODE=%s\nSITE=%s\nORCA_ARCHIVE_DIR=%s\n' "$1" "$2" "${3:-}" "${ORCA_ARCHIVE_DIR:-}" > .env.node
else
  [ -f .env.node ] || { echo "Usage: ./install-node.sh <address of the administration> <one-time code> [public name]"; exit 1; }
  git fetch -q origin; git merge -q --ff-only origin/stable
fi
# Without a name there is no certificate; the web server is then left out and listeners use the port 8000.
S="$(sed -n 's/^SITE=//p' .env.node)"; P=""
case "$S" in *[a-zA-Z]*) P="--profile web";; esac
dc() { docker compose --env-file .env.node -f compose.node.yaml $P "$@"; }
echo "Building, the first time takes several minutes..."
dc build --quiet
dc up -d --remove-orphans
echo "Done. The server appears in the administration within a minute."
echo "Open in the firewall: 80 and 443 (listeners) and 8000 (studio encoders and other servers)."
