#!/bin/bash
# Checks that this machine is ready for development and says how to fix what is not.
# --gemini also makes one free test call to each Gemini model that the assistant uses.
cd "$(dirname "$0")/.." || exit 1
bad=0
ok()   { printf '  ok    %s\n' "$1"; }
warn() { printf '  note  %s\n        %s\n' "$1" "$2"; }
fail() { printf '  FIX   %s\n        %s\n' "$1" "$2"; bad=1; }
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" --no-use && nvm use 26 >/dev/null 2>&1

echo "Tools"
j=$(/usr/libexec/java_home -v 25 2>/dev/null); jv=$("$j/bin/java" -version 2>&1 | head -1)
[[ $jv == *'"25'* ]] && ok "Java 25" || fail "Java 25 not found" "brew install openjdk@25, then link it into ~/Library/Java/JavaVirtualMachines"
[[ $(node -v 2>/dev/null) == v26.* ]] && ok "Node $(node -v)" || fail "Node 26 not active" "nvm install 26 && nvm use 26"
[[ $(pnpm -v 2>/dev/null) == 12.* ]] && ok "pnpm $(pnpm -v)" || fail "pnpm 12 not found" "npm install -g pnpm@12"
docker info >/dev/null 2>&1 && ok "Docker is running" || fail "Docker is not running" "Start Docker Desktop"

[ -d UberCommon ] && ok "UberCommon" || fail "UberCommon is missing" "Clone it next to the services"

echo "Settings (infra/.env)"
val() { sed -n "s/^$1=//p" infra/.env 2>/dev/null | head -1 | tr -d "\"'"; }
if [ -f infra/.env ]; then
  [ -n "$(val MYSQL_ROOT_PASSWORD)" ] && ok "MYSQL_ROOT_PASSWORD" || fail "MYSQL_ROOT_PASSWORD is empty" "Set it in infra/.env"
  for k in JWT_PRIVATE_KEY SERVICE_SECRET DATA_KEY STORAGE_ACCESS_KEY STORAGE_SECRET_KEY PAYMENT_WEBHOOK_SECRET; do
    [ -n "$(val $k)" ] && ok "$k" || fail "$k is empty" "scripts/create-secrets.sh"
  done
  a=$(val ADMIN_PASSWORD); if [ -z "$(val ADMIN_EMAIL)" ] || [ -z "$a" ]; then
    warn "ADMIN_EMAIL and ADMIN_PASSWORD are not set, so there is no admin yet" "Choose them in infra/.env, then restart auth"
  elif [ ${#a} -lt 10 ]; then fail "ADMIN_PASSWORD is too short" "Use at least 10 characters"; else ok "ADMIN_EMAIL and ADMIN_PASSWORD"; fi
  [ -n "$(val GEMINI_API_KEY)" ] && ok "GEMINI_API_KEY" || warn "GEMINI_API_KEY is not set, so only staff answer in the support chat" "Create a free key at https://aistudio.google.com/apikey"
else
  fail "infra/.env is missing" "scripts/create-secrets.sh"
fi

echo "Containers"
for c in mysql redis kafka mailpit storage; do
  h=$(docker inspect -f '{{if and .State.Running .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "uber-infra-$c-1" 2>/dev/null)
  [[ $h == healthy || $h == running ]] && ok "$c" || fail "$c is ${h:-not running}" "docker compose -f infra/docker-compose.yml up -d --wait"
done

echo "Services"
socket=$(val SOCKET_PORT); for s in gateway:8080 discovery:8761 location:7777 "socket:${socket:-3002}" auth:7475 entity:7476 booking:8001 payment:7478 review:7474 admin:7479 support:7480; do
  { nc -z localhost "${s#*:}" || docker ps --format '{{.Names}}' | grep -qx "uber-infra-${s%:*}-1"; } 2>/dev/null && ok "${s%:*} is up on ${s#*:}" || warn "${s%:*} is not running" "scripts/start-all.sh"
done

if [ "$1" = "--gemini" ]; then
  echo "Gemini"
  key=$(val GEMINI_API_KEY); fallback=$(val GEMINI_FALLBACK_MODEL); fallback=${fallback:-gemini-helium}
  if [ -z "$key" ]; then fail "No key to test" "Set GEMINI_API_KEY in infra/.env"; else
    # The key goes in through stdin so it does not show up in the process list.
    for model in "$(val GEMINI_MODEL)" "$fallback"; do model=${model:-gemini-3.5-flash-lite}
    code=$(printf 'header = "x-goog-api-key: %s"\n' "$key" | curl -s -m 30 -o /dev/null -w '%{http_code}' -K - -H 'Content-Type: application/json' \
      -d '{"contents":[{"parts":[{"text":"Reply with the word ok."}]}]}' "https://generativelanguage.googleapis.com/v1beta/models/$model:generateContent")
    case $code in
      200) ok "$model answered";;
      000|429|5*) warn "$model did not answer now (HTTP $code)" "Busy, or the free limit is reached. Try again later. The assistant uses the other model meanwhile.";;
      *) fail "$model returned HTTP $code" "400 or 403: check the key. 404: check the model name.";;
    esac
    done
  fi
fi
echo; [ $bad = 0 ] && echo "Ready." || echo "Fix the items above, then run this again."; exit $bad
