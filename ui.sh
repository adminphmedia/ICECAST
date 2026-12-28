#!/bin/sh
# The administration (made in Lovable) on this server, always in the newest version from GitHub.
#   ./ui.sh setup admin.example.org https://github.com/owner/repository   switches it on
#   ./ui.sh            looks for a new version now
#   ./ui.sh --force    builds the newest version again
#   ./ui.sh --back     returns to the version before; the next change on GitHub is installed again
#   ./ui.sh --status   what is running and how the last attempt ended
#   ./ui.sh --off      switches it off
# Cron runs it every two minutes. A version that cannot be built is not used, the present one stays.
# Broadcasting is not touched. Nothing from .env gets into the build.
set -eu
cd "$(dirname "$0")"; DIR="$(pwd)"
W="$DIR/.ui"; PUB="$DIR/state/ui"; SITE_FILE="$DIR/state/sites/admin.caddy"; CRON=/etc/cron.d/orca-ui; IMAGE=oven/bun:1-alpine
fail() { echo "$*" >&2; exit 1; }
[ -f .env ] || fail "ORCA STREAM is not installed here yet. Run ./install.sh"
get() { sed -n "s/^$1=//p" .env | head -1; }
set_() { if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="ssh -i '$W/key' -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile='$W/known_hosts'"
MODE="${1:-}"
case "$MODE" in ""|setup|--auto|--force|--back|--status|--off) ;; *) fail "Unknown option $MODE";; esac
[ "$(id -u)" = 0 ] || fail "Run it as administrator: sudo ./ui.sh $*"
umask 022
mkdir -p "$W" "$PUB/releases" "$PUB/assets"; chmod 700 "$W"
exec 9>"$W/lock"
if [ "$MODE" = --auto ]; then flock -n 9 || exit 0; else flock -w 1200 9 || fail "Another build is running."; fi

field() { cat "$W/$1" 2>/dev/null || true; }
q() { [ -n "$1" ] && printf '"%s"' "$1" || printf null; }
current() { basename "$(readlink "$PUB/current" 2>/dev/null)" 2>/dev/null || true; }
# Public file, read by the administration: only short commit numbers and times.
report() { # state error
  C="$(current)"
  printf '{"state":%s,"error":%s,"commit":%s,"builtAt":%s,"latestCommit":%s,"checkedAt":"%s"}\n' "$(q "$1")" "$(q "${2:-}")" "$(q "${C##*-}")" "$(q "$(cat "$PUB/releases/$C/.built" 2>/dev/null || true)")" "$(q "$(field tried | cut -c1-12)")" "$(now)" > "$PUB/version.json.new"
  mv "$PUB/version.json.new" "$PUB/version.json"
}
config() { # the address of the server, changed without a new build
  [ -d "$1" ] || return 0
  printf 'window.__ORCA_CONFIG__ = { apiUrl: "%s", demo: false };\n' "$(get PUBLIC_URL)" > "$W/config.js"
  cmp -s "$W/config.js" "$1/orca-config.js" || cp "$W/config.js" "$1/orca-config.js"
}
switch() { ln -sfn "releases/$1" "$PUB/current.new"; mv -T "$PUB/current.new" "$PUB/current"; }
reload_web() {
  # Caddy reads its settings again and leaves the connected listeners alone. An older one has to be restarted.
  docker compose --profile web kill -s USR1 web >/dev/null 2>&1 || true
  sleep 4
  [ "$(docker inspect -f '{{.State.Running}}' "$(docker compose --profile web ps -aq web)" 2>/dev/null)" = true ] || docker compose --profile web up -d --no-deps web >/dev/null 2>&1
  docker compose --profile web logs --since 10s web 2>&1 | grep -q 'successfully reloaded config' || docker compose --profile web restart web >/dev/null 2>&1
}

if [ "$MODE" = --off ]; then
  rm -f "$CRON" "$SITE_FILE"; reload_web
  set_ ORCA_UI_DOMAIN ""
  echo "The administration on this server is switched off. ./ui.sh setup switches it on again."; exit 0
fi
if [ "$MODE" = --status ]; then
  cat "$PUB/version.json" 2>/dev/null || echo "Nothing has been built yet."
  [ ! -s "$W/build.log" ] || { echo; echo "End of the last build:"; tail -n 25 "$W/build.log"; }
  exit 0
fi

if [ "$MODE" = setup ]; then
  D="${2:-$(get ORCA_UI_DOMAIN)}"; R="${3:-$(get ORCA_UI_REPO)}"
  [ -n "$D" ] && [ -n "$R" ] || fail "Usage: ./ui.sh setup admin.example.org https://github.com/owner/repository"
  case "$D" in http://localhost:*) O="$D";; *[!a-zA-Z0-9.-]*) fail "Enter only the name, for example admin.example.org";; *) O="https://$D";; esac
  [ "$D" != "$(get ORCA_DOMAIN)" ] || fail "The administration needs its own name, for example admin.example.org. $D belongs to the broadcasts."
  case "$R" in *[!a-zA-Z0-9.:/@_-]*) fail "The address of the repository is not valid.";; esac
  case "$D" in http:*) ;; *)
    A="$(getent ahostsv4 "$D" | awk '{print $1; exit}')"; S="$(getent ahostsv4 "$(get ORCA_DOMAIN)" | awk '{print $1; exit}')"
    [ -n "$A" ] || fail "$D has no DNS record yet. Add a record A with the same address as $(get ORCA_DOMAIN) (${S:-unknown}) and run this again."
    [ "$A" = "$S" ] || echo "Warning: $D points to $A, but $(get ORCA_DOMAIN) to $S. The certificate can be issued only when it leads to this server."
  esac
  if ! git ls-remote -q "$R" HEAD >/dev/null 2>&1; then
    case "$R" in https://github.com/*) R="$(echo "$R" | sed -E 's#^https://github.com/#git@github.com:#; s#/$##; s#(\.git)?$#.git#')";; esac
    command -v ssh-keygen >/dev/null || fail "The program ssh is missing: apt install openssh-client"
    [ -f "$W/key" ] || ssh-keygen -q -t ed25519 -N "" -C "orca-administration" -f "$W/key"
    while ! git ls-remote -q "$R" HEAD >/dev/null 2>"$W/git.err"; do
      echo; echo "The repository is private, so this server needs a key for reading it."
      echo "1. Open https://github.com/$(echo "$R" | sed -E 's#^git@github.com:##; s#\.git$##')/settings/keys/new"
      echo "2. Paste this key and leave 'Allow write access' off:"; echo; cat "$W/key.pub"; echo
      [ -t 0 ] || fail "3. Then run this again."
      printf "3. Then press Enter here (Ctrl+C = stop). "; read -r _
      git ls-remote -q "$R" HEAD >/dev/null 2>"$W/git.err" || { echo; echo "GitHub answered:"; tail -n 3 "$W/git.err"; }
    done
  fi
  set_ ORCA_UI_REPO "$R"; set_ ORCA_UI_DOMAIN "$D"
  rm -f "$W/tried" "$W/failures"
fi

D="$(get ORCA_UI_DOMAIN)"; R="$(get ORCA_UI_REPO)"; BRANCH="$(get ORCA_UI_BRANCH)"; BRANCH="${BRANCH:-main}"
[ -n "$D" ] || fail "Switch it on first: ./ui.sh setup admin.example.org https://github.com/owner/repository"

if [ "$MODE" = --back ]; then
  C="$(current)"; P="$(ls -1 "$PUB/releases" | awk -v c="$C" '$0 < c' | tail -n 1)"
  [ -n "$P" ] || fail "There is no older version here."
  config "$PUB/releases/$P"; switch "$P"; report returned
  echo "Version ${P##*-} is running again. The next change on GitHub is installed as usual."; exit 0
fi

config "$PUB/current"
NEW="$(git ls-remote -q "$R" "refs/heads/$BRANCH" 2>"$W/git.err" | cut -f1)" || NEW=""
[ -n "$NEW" ] || { report failed unreachable; fail "The repository cannot be reached: $(tail -n 2 "$W/git.err")"; }
FAILS="$(field failures)"; FAILS="${FAILS:-0}"
if [ "$NEW" = "$(field tried)" ] && [ "$MODE" != --force ]; then
  if [ "$FAILS" = 0 ]; then
    # A version returned to by hand stays marked as such.
    grep -q '"state":"returned"' "$PUB/version.json" 2>/dev/null && report returned || report ok
    echo "The administration is up to date."; exit 0
  fi
  # A failure may be only a network problem: two more attempts, half an hour apart.
  if [ "$MODE" = --auto ] && { [ "$FAILS" -ge 3 ] || [ -z "$(find "$W/tried" -mmin +30)" ]; }; then report failed build; exit 0; fi
fi
[ "$NEW" = "$(field tried)" ] || FAILS=0
echo "$NEW" > "$W/tried"; echo $((FAILS+1)) > "$W/failures"

bad() {
  docker rm -f orca-ui-build >/dev/null 2>&1 || true
  rm -rf "$W/build"; report failed build
  echo "$1" >> "$W/build.log"; tail -n 25 "$W/build.log" >&2
  [ -e "$PUB/current" ] || fail "The administration could not be built."
  fail "The new version could not be built. The present one keeps running."
}
echo "Building the administration ($(echo "$NEW" | cut -c1-12))..."; report building; : > "$W/build.log"
rm -rf "$W/build"
git clone -q --depth 1 --branch "$BRANCH" "$R" "$W/build" >> "$W/build.log" 2>&1 || bad "The repository could not be downloaded."
NEW="$(git -C "$W/build" rev-parse HEAD)"; echo "$NEW" > "$W/tried"; rm -rf "$W/build/.git"
docker rm -f orca-ui-build >/dev/null 2>&1 || true
# The programs of the repository run apart from the server, with little of its power, so that broadcasting has priority.
timeout 900 docker run --rm --name orca-ui-build --cpus 2 --cpu-shares 128 --memory 3g --pids-limit 1000 --cap-drop ALL --security-opt no-new-privileges \
  -e CI=1 -v "$W/build:/app" -v orca-ui-cache:/root/.bun/install/cache -w /app "$IMAGE" sh -c 'bun install --frozen-lockfile && bun run build:self-host' >> "$W/build.log" 2>&1 </dev/null || bad "The build failed."
OUT="$W/build/dist-self-host"
[ -s "$OUT/index.html" ] && [ -z "$(find "$OUT" -type l)" ] && grep -q 'id="root"' "$OUT/index.html" || bad "The build has no usable start page."
FILES="$(grep -oE '(src|href)="/assets/[^"]+"' "$OUT/index.html" | cut -d'"' -f2)"
[ -n "$FILES" ] || bad "The start page has no program."
for f in $FILES; do [ -s "$OUT$f" ] || bad "The file $f is missing."; done

NAME="$(date -u +%Y%m%d%H%M%S)-$(echo "$NEW" | cut -c1-12)"
config "$OUT"; now > "$OUT/.built"
chmod -R u=rwX,go=rX "$OUT"; mv "$OUT" "$PUB/releases/$NAME"
# Pages opened before the change still ask for the older files, so these stay as long as their version.
cp -rn "$PUB/releases/$NAME/assets/." "$PUB/assets/" 2>/dev/null || cp -r "$PUB/releases/$NAME/assets/." "$PUB/assets/"
switch "$NAME"; echo 0 > "$W/failures"; rm -rf "$W/build"
ls -1 "$PUB/releases" | grep -vx "$NAME" | sort -r | tail -n +5 | while read -r d; do rm -rf "$PUB/releases/$d"; done
(cd "$PUB/assets" && find . -type f) | while read -r f; do ls "$PUB"/releases/*/assets/"$f" >/dev/null 2>&1 || rm -f "$PUB/assets/$f"; done
report ok
echo "The administration ${NEW%"${NEW#????????????}"} is running."

if [ "$MODE" = setup ]; then
  case "$D" in http:*) O="$D";; *) O="https://$D";; esac
  # First in the list: links in e-mails lead to the first address.
  OLD="$(get CORS_ORIGINS)"; C="$O$(printf '%s' "$OLD" | tr ',' '\n' | sed 's/^ *//; s/ *$//' | grep -vxF "$O" | grep . | sed 's/^/,/' | tr -d '\n' || true)"
  if [ "$C" != "$OLD" ]; then set_ CORS_ORIGINS "$C"; docker compose up -d --no-deps api >/dev/null 2>&1 || echo "The API did not start. See: docker compose logs api"; fi
  mkdir -p state/sites; chmod 755 state/sites
  cat > "$SITE_FILE" <<J
$D {
	encode
	header {
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		Referrer-Policy strict-origin-when-cross-origin
	}
	handle /assets/* {
		root * /etc/orca/ui
		@there file
		header @there Cache-Control "public, max-age=31536000, immutable"
		file_server
	}
	handle /version.json {
		root * /etc/orca/ui
		header Cache-Control no-store
		file_server
	}
	handle {
		root * /etc/orca/ui/current
		try_files {path} /index.html
		header Cache-Control no-cache
		file_server
	}
}
J
  chmod 644 "$SITE_FILE"; reload_web
  if [ -d /etc/cron.d ]; then printf '*/2 * * * * root sh "%s/ui.sh" --auto >/dev/null 2>&1\n' "$DIR" > "$CRON"; chmod 644 "$CRON"; else echo "There is no cron here: run ./ui.sh --auto regularly in another way."; fi
  echo; echo "The administration is at $O"
  echo "Every change on GitHub appears there by itself, usually within three minutes."
fi
