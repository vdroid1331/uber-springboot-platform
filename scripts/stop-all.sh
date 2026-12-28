#!/bin/bash
# Stops the services started by scripts/start-all.sh
RUN="$(cd "$(dirname "$0")/.." && pwd)/.run"
[ -s "$RUN/pids" ] || { echo "Nothing to stop"; exit 0; }
while read -r pid; do
  [[ $(ps -o command= -p "$pid" 2>/dev/null) == *"/build/libs/"* ]] && kill "$pid"
done <"$RUN/pids"
for _ in $(seq 1 40); do
  alive=0; while read -r pid; do [[ $(ps -o command= -p "$pid" 2>/dev/null) == *"/build/libs/"* ]] && alive=1; done <"$RUN/pids"
  [ $alive = 0 ] && break; sleep 0.5
done
[ $alive = 0 ] && { rm "$RUN/pids"; echo "Stopped"; } || { echo "Some services are still running"; exit 1; }
