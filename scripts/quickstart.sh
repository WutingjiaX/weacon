#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker compose version >/dev/null
if [ ! -f .env ]; then
  if command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
    node scripts/init.mjs "$@"
  else
    docker run --rm --env WEACON_PORT --user "$(id -u):$(id -g)" -v "$PWD:/app" -w /app \
      node:24.18.1-bookworm-slim node scripts/init.mjs "$@"
  fi
fi
docker compose up --build --detach --wait
grep '^WEACON_PUBLIC_URL=' .env
