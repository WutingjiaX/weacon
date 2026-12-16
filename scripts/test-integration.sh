#!/bin/sh
# A loopback-only, disposable MySQL service for the built platform and dashboard.
set -eu
cd "$(dirname "$0")/.."
random_hex() { openssl rand -hex 32; }
MYSQL_ROOT_PASSWORD=$(random_hex)
MYSQL_PASSWORD=$(random_hex)
export MYSQL_ROOT_PASSWORD MYSQL_PASSWORD
export WEACON_DB_DATABASE=weacon_test WEACON_DB_HOST=127.0.0.1 WEACON_DB_USER=weacon_test
export WEACON_DB_PASSWORD="$MYSQL_PASSWORD" WEACON_DB_ALLOW_PUBLIC_KEY_RETRIEVAL=1 WEACON_DATABASE_MODE=local
export DASHBOARD_DB_USER=weacon_read
DASHBOARD_DB_PASSWORD=$(random_hex)
export DASHBOARD_DB_PASSWORD
unset WEACON_DB_CA_FILE
container=$(docker run --rm -d -p 127.0.0.1::3306 \
  -e MYSQL_ROOT_PASSWORD -e MYSQL_PASSWORD -e MYSQL_ROOT_HOST=localhost \
  -e MYSQL_DATABASE="$WEACON_DB_DATABASE" -e MYSQL_USER="$WEACON_DB_USER" mysql:8.4 \
  --default-time-zone=+00:00 --collation-server=utf8mb4_unicode_ci)
cleanup() { docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
unset MYSQL_ROOT_PASSWORD MYSQL_PASSWORD
WEACON_DB_PORT=$(docker port "$container" 3306/tcp | sed -n 's/^127\.0\.0\.1://p')
case "$WEACON_DB_PORT" in ''|*[!0-9]*) echo "Cannot resolve private MySQL port" >&2; exit 1;; esac
export WEACON_DB_PORT
attempts=0
until docker exec "$container" sh -ec 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h127.0.0.1 -u "$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT 1"' >/dev/null 2>&1; do
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 90 ]; then echo "MySQL did not become ready" >&2; exit 1; fi
  sleep 1
done
node platform/bin/migrate-rds-schema.mjs
node platform/bin/migrate-rds-schema.mjs
docker exec -i "$container" sh -ec 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot weacon_test' <<SQL
CREATE USER 'weacon_read'@'%' IDENTIFIED BY '$DASHBOARD_DB_PASSWORD';
GRANT SELECT ON weacon_test.weacon_analytics_events TO 'weacon_read'@'%';
GRANT SELECT ON weacon_test.weacon_task_chats TO 'weacon_read'@'%';
GRANT SELECT ON weacon_test.weacon_users TO 'weacon_read'@'%';
GRANT SELECT ON weacon_test.weacon_user_bot_messages TO 'weacon_read'@'%';
GRANT SELECT (id, owner_sso_id) ON weacon_test.weacon_user_bots TO 'weacon_read'@'%';
SQL
node --test --test-concurrency=1 tests/self-hosted.e2e.mjs tests/oidc.e2e.mjs tests/dashboard.e2e.mjs
