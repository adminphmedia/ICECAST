#!/bin/sh
# Updates ORCA STREAM to the newest version. Settings, statistics, recordings and passwords stay as they are.
#   ./update.sh                    update to the newest release
#   ./update.sh --keep-broadcast   update the administration now and the broadcasting part another time
#   ./update.sh --check            only find out whether a newer version exists
#   ./update.sh --key              set up access to a private repository
set -eu
cd "$(dirname "$0")"
DIR="$(pwd)"; YES=""; KEEP=""; CHECK=""; TARGET=""
for a in "$@"; do case "$a" in --yes) YES=1;; --keep-broadcast) KEEP=1;; --check) CHECK=1;; --key) TARGET=key;; -*) echo "Unknown option $a"; exit 1;; *) TARGET="$a";; esac; done
say() { echo; echo "== $*"; }
fail() { echo "$*" >&2; exit 1; }
[ -d .git ] || fail "This folder was not created with git clone, so there is nothing to update from. See the documentation, chapter Updates."

if [ "$TARGET" = key ]; then
  # A key for reading this one repository, kept on this server only.
  mkdir -p .git/orca; chmod 700 .git/orca
  [ -f .git/orca/key ] || ssh-keygen -q -t ed25519 -N "" -C "orca-stream-update" -f .git/orca/key
  URL="$(git remote get-url origin | sed -E 's#^https://github.com/#git@github.com:#; s#(\.git)?$#.git#')"
  git remote set-url origin "$URL"
  git config core.sshCommand "ssh -i $DIR/.git/orca/key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
  echo "Open https://github.com/$(echo "$URL" | sed -E 's#^git@github.com:##; s#\.git$##')/settings/keys/new"
  echo "Paste this key and leave 'Allow write access' off:"; echo; cat .git/orca/key.pub; echo
  echo "Then try it with ./update.sh --check"
  exit 0
fi

mkdir -p state backups; chmod 700 backups
OLD="$(git rev-parse HEAD)"; FROM="$(cat VERSION 2>/dev/null || echo 0.1.0)"
export GIT_TERMINAL_PROMPT=0
json() { printf '%s' "$1" | tr '\n' ' ' | sed 's/\\/\\\\/g; s/"/\\"/g; s/[[:cntrl:]]/ /g'; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# Read by the administration, see GET /system/update.
report() { # state error
  cat > state/update.json.new <<J
{"state":"$1","error":$([ -n "${2:-}" ] && printf '"%s"' "$(json "$2")" || echo null),"from":"$FROM","latest":${LATEST_JSON:-null},"notes":${NOTES_JSON:-null},"affectsBroadcast":${AFFECTS:-null},"checkedAt":"$(now)","startedAt":${STARTED:-null},"finishedAt":${FINISHED:-null},"folder":"$(json "$DIR")"}
J
  chmod 644 state/update.json.new; mv state/update.json.new state/update.json
}

[ ! -f deploy/prepare.sh ] || sh deploy/prepare.sh || true
git fetch -q --prune origin 2>/dev/null || { report failed "The repository cannot be reached"; fail "The repository cannot be reached. If it is private now, run ./update.sh --key"; }
if [ -z "$TARGET" ]; then
  # Released versions are on the branch stable, work in progress on main.
  TARGET=origin/stable; git rev-parse --verify -q origin/stable >/dev/null || TARGET=origin/main
fi
NEW="$(git rev-parse --verify -q "$TARGET^{commit}")" || fail "Unknown version $TARGET"
if git merge-base --is-ancestor "$NEW" "$OLD"; then NEW="$OLD"; fi
TO="$(git show "$NEW:VERSION" 2>/dev/null || echo "$TARGET")"; LATEST_JSON="\"$(json "$TO")\""
note() { git show "$NEW:CHANGELOG.$1.md" 2>/dev/null | awk '/^## /{n++} n==1 && !/^## /' | awk '{printf "%s\\n", $0}' | sed 's/"/\\"/g; s/\t/ /g'; }
NOTES_JSON="{\"cs\":\"$(note cs)\",\"en\":\"$(note en)\"}"
if git diff --quiet "$OLD" "$NEW" -- node compose.yaml; then AFFECTS=false; else AFFECTS=true; fi
if [ "$OLD" = "$NEW" ]; then AFFECTS=false; report idle; echo "ORCA STREAM $FROM is up to date."; exit 0; fi
if [ -n "$CHECK" ]; then report idle; echo "Version $TO is available (installed: $FROM). Update with ./update.sh"; exit 0; fi

[ -f .env ] || fail "ORCA STREAM is not installed here yet. Run ./install.sh"
[ -z "$(git status --porcelain --untracked-files=no)" ] || fail "Files of the program were changed by hand: $(git status --porcelain --untracked-files=no | head -5). Put them back with git checkout . and try again."
exec 9>state/lock; flock -n 9 || fail "Another update is running."
if [ $AFFECTS = true ] && [ -z "$KEEP" ] && [ -z "$YES" ] && [ -t 0 ]; then
  echo "Version $TO also changes the broadcasting part. Listeners and studios are disconnected for about half a minute."
  printf "Update everything now? [Y = everything / n = only the administration, broadcasting later] "; read -r A
  case "$A" in n*|N*) KEEP=1;; esac
fi
STARTED="\"$(now)\""
P=""; ! grep -q "^ORCA_PHONE=1" .env || P="--profile phone"
dc() { docker compose --profile web $P "$@"; }
report running
trap 'report failed "Interrupted"; exit 1' INT TERM

say "1/4 Backup"
B="backups/$(date +%Y%m%d-%H%M%S)-$FROM"; (umask 077; mkdir -p "$B"; cp .env "$B/env"; : > "$B/database.dump")
dc up -d db >/dev/null 2>&1; i=0; until dc exec -T db pg_isready -q -U orca; do i=$((i+1)); [ $i -lt 30 ] || { report failed "The database does not respond"; fail "The database does not respond"; }; sleep 1; done
dc exec -T db pg_dump -U orca -Fc orca > "$B/database.dump" && [ -s "$B/database.dump" ] || { report failed "The backup could not be made"; fail "The backup could not be made. Nothing was changed."; }
for s in api node; do docker image inspect "orca-$s:latest" >/dev/null 2>&1 && docker tag "orca-$s:latest" "orca-$s:previous"; done
# The five newest backups of updates are kept.
ls -1dt backups/*/ | tail -n +6 | while read -r d; do rm -rf "$d"; done
echo "Saved in $B"

say "2/4 Preparing version $TO, the present one keeps running"
git checkout -q --detach "$NEW"
undo_files() { git checkout -q --detach "$OLD"; for s in api node; do docker image inspect "orca-$s:previous" >/dev/null 2>&1 && docker tag "orca-$s:previous" "orca-$s:latest"; done; }
if ! dc build --quiet; then undo_files; FINISHED="\"$(now)\""; report failed "The new version could not be built"; fail "The new version could not be built. The present version keeps running, nothing was changed."; fi

[ ! -f deploy/prepare.sh ] || sh deploy/prepare.sh || true
say "3/4 Starting"
answers() { dc exec -T api node -e "fetch('http://127.0.0.1:8080/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; }
restarts() { docker inspect -f '{{.RestartCount}}' "$(dc ps -aq api)" 2>/dev/null || echo 99; }
# Answering once is not enough: it must go on for a while without a restart.
healthy() {
  i=0; ok=0
  while [ $ok -lt 6 ]; do
    if answers; then ok=$((ok+1)); else ok=0; fi
    [ "$(restarts)" -lt 3 ] || return 1
    i=$((i+1)); [ $i -lt 70 ] || return 1
    sleep 2
  done
  [ "$(restarts)" = 0 ]
}
back() {
  say "The new version does not work: $1. Going back to $FROM."
  dc logs --tail 30 api 2>/dev/null || true
  dc stop api >/dev/null 2>&1 || true
  undo_files
  # The new version may have changed the database; the copy from before the update fits the old one.
  dc exec -T db psql -q -U orca -d postgres -c 'drop database orca with (force)' -c 'create database orca' && dc exec -T db pg_restore -U orca -d orca --no-owner < "$B/database.dump"
  if [ -n "$BROADCAST" ]; then dc up -d --remove-orphans; else dc up -d --no-deps api web; fi
  FINISHED="\"$(now)\""
  if healthy; then report rolled_back "$1"; fail "Version $FROM is running again. The backup stays in $B."; else report failed "$1"; fail "Version $FROM did not start either. The backup is in $B."; fi
}
BROADCAST=""
dc up -d --no-deps api || back "the administration did not start"
healthy || back "the administration did not start"
dc up -d --no-deps web || back "the web server did not start"
# Phones are an addition: a problem there is no reason to go back.
[ -z "$P" ] || dc up -d --no-deps phone || echo "The telephone part did not start. See: docker compose --profile phone logs phone"
if [ -n "$KEEP" ] && [ $AFFECTS = true ]; then
  echo "The broadcasting part stays at the previous version. Bring it up to date later with: docker compose up -d node"
else
  # Compose replaces the container only when something in it changed. Otherwise the broadcast is not touched.
  BROADCAST=1
  dc up -d --no-deps node || back "the broadcasting part did not start"
  sleep 5; i=0
  until [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$(dc ps -q node)" 2>/dev/null)" = "true 0" ] && dc exec -T node test -f /data/agent/alive 2>/dev/null; do i=$((i+1)); [ $i -lt 30 ] || back "the broadcasting part did not start"; sleep 2; done
fi

say "4/4 Done"
docker image prune -f >/dev/null 2>&1 || true
FROM="$TO"; AFFECTS=false; FINISHED="\"$(now)\""; report done
echo "ORCA STREAM $TO is running. The state before the update is saved in $B."
