#!/bin/bash
# Stops everything started by scripts/start-all.sh. Database contents are kept.
cd "$(dirname "$0")/.." || exit 1
PIDS=.run/pids
ours() { [[ $(ps -o command= -p "$1" 2>/dev/null) == *"build/libs/app.jar"* ]]; }
if [ -s "$PIDS" ]; then
  while read -r pid; do ours "$pid" && kill "$pid"; done <"$PIDS"
  for _ in $(seq 1 60); do
    alive=0; while read -r pid; do ours "$pid" && alive=1; done <"$PIDS"
    [ $alive = 0 ] && break; sleep 0.5
  done
  [ $alive = 0 ] || { echo "Some services are still running"; exit 1; }
  rm "$PIDS"
fi
docker compose -f infra/docker-compose.yml --env-file infra/.env --profile app stop 2>/dev/null
echo "Stopped"
