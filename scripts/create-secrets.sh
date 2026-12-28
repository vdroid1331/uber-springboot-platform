#!/bin/bash
# Adds missing random secrets to infra/.env. Never changes one that is already set.
cd "$(dirname "$0")/.." || exit 1
umask 077
[ -f infra/.env ] || cp infra/.env.example infra/.env
chmod 600 infra/.env
add() { # name, command
  grep -q "^$1=." infra/.env && return
  value=$(eval "$2") && [ -n "$value" ] || { echo "Could not create $1"; exit 1; }
  grep -v "^$1=" infra/.env >infra/.env.new
  # The secret goes through a shell builtin, so it does not show up in the process list
  printf '%s=%s\n' "$1" "$value" >>infra/.env.new && mv infra/.env.new infra/.env && echo "Created $1"
}
add MYSQL_ROOT_PASSWORD "openssl rand -hex 24"
add SERVICE_SECRET "openssl rand -hex 32"
add DATA_KEY "openssl rand -hex 32"
add STORAGE_ACCESS_KEY "openssl rand -hex 10"
add STORAGE_SECRET_KEY "openssl rand -hex 32"
add PAYMENT_WEBHOOK_SECRET "openssl rand -hex 32"
add JWT_PRIVATE_KEY "openssl genrsa 2048 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -outform DER | base64 | tr -d '\\n'"
echo "infra/.env is complete"
