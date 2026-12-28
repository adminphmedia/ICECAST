#!/bin/sh
# Health of disks and state of containers for the administration. Run by cron every five minutes, only reads.
cd "$(dirname "$0")/.." || exit 0
[ -d state ] || exit 0
disks=""
if command -v smartctl >/dev/null 2>&1; then
  for d in $(lsblk -dno NAME,TYPE 2>/dev/null | awk '$2=="disk"{print $1}'); do
    i="$(smartctl -i -H -A "/dev/$d" 2>/dev/null)" || true
    ok="$(printf '%s' "$i" | awk -F: '/overall-health|SMART Health Status/{gsub(/ /,"",$2); print ($2=="PASSED"||$2=="OK")?"true":"false"; exit}')"
    m="$(printf '%s' "$i" | awk -F: '/^(Device Model|Model Number|Product)/{sub(/^ */,"",$2); gsub(/["\\]/,"",$2); print $2; exit}')"
    t="$(printf '%s' "$i" | awk '/^194|^190/{print $10; exit} /^Temperature:/{print $2; exit}' | tr -cd 0-9)"
    w="$(printf '%s' "$i" | awk '/^Percentage Used:/{print $3; exit}' | tr -cd 0-9)"
    r="$(printf '%s' "$i" | awk '/Reallocated_Sector_Ct/{print $10; exit}' | tr -cd 0-9)"
    disks="$disks${disks:+,}{\"name\":\"$d\",\"model\":\"$m\",\"healthy\":${ok:-null},\"celsius\":${t:-null},\"wearPercent\":${w:-null},\"reallocatedSectors\":${r:-null}}"
  done
fi
containers="$(docker compose --profile web --profile phone ps -aq 2>/dev/null | xargs -r docker inspect -f '{"name":"{{index .Config.Labels "com.docker.compose.service"}}","state":"{{.State.Status}}","health":{{if .State.Health}}"{{.State.Health.Status}}"{{else}}null{{end}},"startedAt":"{{.State.StartedAt}}","restarts":{{.RestartCount}}}' 2>/dev/null | paste -sd, -)"
printf '{"checkedAt":"%s","disks":[%s],"containers":[%s]}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$disks" "$containers" > state/host.json.new && chmod 644 state/host.json.new && mv state/host.json.new state/host.json
