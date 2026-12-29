#!/bin/bash
# Builds and starts the infrastructure and every service. Stop with scripts/stop-all.sh
#   --no-build  use the jars from the last build
#   --docker    run the services in containers instead of directly (for demos)
# Logs: .run/<service>.log, or docker compose logs with --docker
cd "$(dirname "$0")/.." || exit 1
ROOT=$PWD; RUN=$ROOT/.run; mkdir -p "$RUN"
COMPOSE=(docker compose -f infra/docker-compose.yml --env-file infra/.env)
# Set SOCKET_PORT in infra/.env if another program uses 3002
export SOCKET_PORT=${SOCKET_PORT:-$(sed -n 's/^SOCKET_PORT=//p' infra/.env 2>/dev/null)}; SOCKET_PORT=${SOCKET_PORT:-3002}
SERVICES="UberServiceDiscovery:8761 UberProject-EntityService:7476 Uber-auth-service:7475 UberProject-BookingService:8001 UberProject-PaymentService:7478 UberProject-LocationService:7777 UberSocketServer:$SOCKET_PORT Uber-review-service:7474 UberAdminService:7479 UberSupportService:7480 UberGateway:8080"
build=1; docker=0
for a in "$@"; do case $a in --no-build) build=0;; --docker) docker=1;; *) echo "Unknown option $a"; exit 1;; esac; done
JAVA_HOME=$(/usr/libexec/java_home -v 25) || { echo "Java 25 not found. Run scripts/doctor.sh"; exit 1; }
export JAVA_HOME
[ -f infra/.env ] || { echo "infra/.env is missing. Run scripts/doctor.sh"; exit 1; }
[ -s "$RUN/pids" ] && { echo "Already started? Run scripts/stop-all.sh first."; exit 1; }
if [ $docker = 0 ] || [ -z "$("${COMPOSE[@]}" --profile app ps -q discovery 2>/dev/null)" ]; then
  ports=$SERVICES; [ $docker = 1 ] && ports="discovery:8761 gateway:8080" # the others stay inside Docker
  for s in $ports; do nc -z localhost "${s#*:}" 2>/dev/null && { echo "Port ${s#*:} is already in use"; exit 1; }; done
fi

if [ $build = 1 ]; then
  for s in $SERVICES; do echo "building ${s%:*}"; (cd "${s%:*}" && ./gradlew -q bootJar) || exit 1; done
fi
if [ $docker = 1 ]; then
  "${COMPOSE[@]}" --profile app up -d --build --wait && echo "All services are running in containers"
  exit
fi
"${COMPOSE[@]}" up -d --wait || exit 1

fail() { "$ROOT/scripts/stop-all.sh"; exit 1; }
for s in $SERVICES; do # the order does not matter
  d=${s%:*}
  (cd "$ROOT/$d" && exec "$JAVA_HOME/bin/java" -Xmx256m -jar build/libs/app.jar >"$RUN/$d.log" 2>&1) &
  echo "$!" >>"$RUN/pids"
done
for s in $SERVICES; do
  up=0
  for _ in $(seq 1 180); do curl -sf -o /dev/null "localhost:${s#*:}/actuator/health" && { up=1; break; }; sleep 0.5; done
  [ $up = 1 ] && echo "started ${s%:*} on ${s#*:}" || { echo "${s%:*} did not start. See .run/${s%:*}.log"; grep -m1 -A6 -E 'Description:|Caused by' "$RUN/${s%:*}.log" | cut -c1-200; fail; }
done
