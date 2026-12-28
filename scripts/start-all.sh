#!/bin/bash
# Builds and starts every service. Logs: .run/<service>.log   Stop with scripts/stop-all.sh
# --no-build skips the build. Needs infra running: docker compose -f infra/docker-compose.yml up -d --wait
cd "$(dirname "$0")/.." || exit 1
ROOT=$PWD; RUN=$ROOT/.run; mkdir -p "$RUN"
JAVA_HOME=$(/usr/libexec/java_home -v 25) || { echo "Java 25 not found. Run scripts/doctor.sh"; exit 1; }
export JAVA_HOME
[ -f infra/.env ] || { echo "infra/.env is missing. Run scripts/doctor.sh"; exit 1; }
[ -s "$RUN/pids" ] && { echo "Already started? Run scripts/stop-all.sh first."; exit 1; }
for p in 8761 7777 3002 7475 8001 7474; do nc -z localhost $p 2>/dev/null && { echo "Port $p is already in use"; exit 1; }; done

if [ "$1" != "--no-build" ]; then
  (cd UberProject-EntityService && ./gradlew -q publishToMavenLocal) || exit 1
  for d in UberServiceDiscovery UberProject-LocationService UberSocketServer Uber-auth-service UberProject-BookingService Uber-review-service; do
    echo "building $d"; (cd "$d" && ./gradlew -q bootJar) || exit 1
  done
fi

start() { # folder port
  local jar; jar=$(ls "$ROOT/$1"/build/libs/*.jar 2>/dev/null | grep -v plain | head -1)
  [ -n "$jar" ] || { echo "$1 has not been built"; fail; }
  (cd "$ROOT/$1" && exec "$JAVA_HOME/bin/java" -Xmx256m -jar "$jar" >"$RUN/$1.log" 2>&1) &
  echo "$!" >>"$RUN/pids"
}
fail() { "$ROOT/scripts/stop-all.sh"; exit 1; }
ready() { # folder port
  for _ in $(seq 1 120); do nc -z localhost "$2" 2>/dev/null && { echo "started $1 on $2"; return; }; sleep 0.5; done
  echo "$1 did not start. See .run/$1.log"; grep -m1 -A6 -E 'Description:|Caused by' "$RUN/$1.log" | cut -c1-200; fail
}
start UberServiceDiscovery; ready UberServiceDiscovery 8761
start UberProject-LocationService; start UberSocketServer; start Uber-auth-service
ready UberProject-LocationService 7777; ready UberSocketServer 3002; ready Uber-auth-service 7475
# Booking looks these two up once while starting (plan task 0.8 removes this wait)
for _ in $(seq 1 120); do
  apps=$(curl -s localhost:8761/eureka/apps); [[ $apps == *"<name>LOCATIONSERVICE</name>"* && $apps == *"<name>UBERSOCKETSERVER</name>"* ]] && break; sleep 0.5
done
# Review uses tables created by auth's migrations, so it starts after auth
start UberProject-BookingService; start Uber-review-service
ready UberProject-BookingService 8001; ready Uber-review-service 7474
