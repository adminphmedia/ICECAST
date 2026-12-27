#!/bin/sh
# Keeps the agent running. Icecast and the engines are separate processes: when only the agent ends, they go on.
# Stopping the container stops everything.
umask 077
trap 'trap "" TERM; kill -TERM -1; sleep 4; exit 0' TERM INT
while :; do
  node --disable-warning=ExperimentalWarning /opt/orca/node/agent/src/main.ts &
  wait $!
  sleep 1
done
