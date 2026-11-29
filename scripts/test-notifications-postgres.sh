#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
: "${HU_API_DIR:?Set HU_API_DIR to a local hu-api clone containing the pinned contract revision.}"
api_ref="${HU_API_REF:-HEAD}"
suite="${1:-notifications}"
case "$suite" in notifications|role-sync|boost-observation) ;; *) echo 'Unknown PostgreSQL test suite.' >&2; exit 1;; esac
git -C "$HU_API_DIR" cat-file -e "$api_ref:supabase/migrations/20261129140000_notification_audiences.sql" ||
  { echo 'The HU-010A.4 backend migration is required at HU_API_REF.' >&2; exit 1; }
pg_bin="${PG_BIN_DIR:-$(pg_config --bindir)}"
for program in initdb pg_ctl psql; do
  test -x "$pg_bin/$program" || { echo "PostgreSQL 17+ binaries are required." >&2; exit 1; }
done

work="$(mktemp -d)"
cleanup() {
  if test -s "$work/data/postmaster.pid"; then
    "$pg_bin/pg_ctl" -D "$work/data" stop -m immediate >/dev/null
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export HU_BOT_TEST_PG_PORT
HU_BOT_TEST_PG_PORT="$(node --input-type=module -e '
  import { createServer } from "node:net";
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    console.log(server.address().port);
    server.close();
  });
')"
export HU_BOT_TEST_PG_PASSWORD
HU_BOT_TEST_PG_PASSWORD="$(openssl rand -hex 24)"
export HU_BOT_TEST_PG_CA="$work/cert.pem"

printf '%s\n' "$HU_BOT_TEST_PG_PASSWORD" > "$work/password"
"$pg_bin/initdb" -D "$work/data" -U postgres --no-locale -E UTF8 \
  --auth=scram-sha-256 --pwfile="$work/password" >/dev/null
rm "$work/password"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost' -keyout "$work/key.pem" -out "$HU_BOT_TEST_PG_CA" \
  >/dev/null 2>&1
chmod 600 "$work/key.pem"
cat >> "$work/data/postgresql.conf" <<CONFIG
listen_addresses = '127.0.0.1'
port = $HU_BOT_TEST_PG_PORT
unix_socket_directories = ''
ssl = on
ssl_cert_file = '$HU_BOT_TEST_PG_CA'
ssl_key_file = '$work/key.pem'
CONFIG
"$pg_bin/pg_ctl" -D "$work/data" -l "$work/postgres.log" -w start >/dev/null

psql_local() {
  PGPASSWORD="$HU_BOT_TEST_PG_PASSWORD" PGSSLMODE=verify-full PGSSLROOTCERT="$HU_BOT_TEST_PG_CA" \
    "$pg_bin/psql" -X -q -v ON_ERROR_STOP=1 -h localhost -p "$HU_BOT_TEST_PG_PORT" \
    -U postgres -d postgres "$@"
}
psql_local -f tests/fixtures/auth-stubs.sql
git -C "$HU_API_DIR" archive "$api_ref" supabase/migrations | tar -x -C "$work"
for migration in "$work"/supabase/migrations/*.sql; do
  psql_local --single-transaction -f "$migration"
done
psql_local -v "fixture_password=$HU_BOT_TEST_PG_PASSWORD" <<'SQL'
create role hu_bot_notification_login login noinherit nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls password :'fixture_password';
grant hu_notification_consumer to hu_bot_notification_login with inherit false, set true;
SQL
if [[ "$suite" == role-sync ]]; then
  git -C "$HU_API_DIR" show "$api_ref:supabase/tests/fixtures/role-sync.psql" > "$work/role-sync-fixture.sql"
  psql_local --single-transaction -f "$work/role-sync-fixture.sql"
  psql_local -v "fixture_password=$HU_BOT_TEST_PG_PASSWORD" <<'SQL'
create role hu_role_sync_login login noinherit nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls password :'fixture_password';
grant hu_role_sync_consumer to hu_role_sync_login with inherit false, set true;
SQL
fi
if [[ "$suite" == boost-observation ]]; then
  psql_local -v "fixture_password=$HU_BOT_TEST_PG_PASSWORD" <<'SQL'
create role hu_boost_observation_login login noinherit nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls password :'fixture_password';
grant hu_boost_consumer to hu_boost_observation_login with inherit false, set true;
SQL
fi
node node_modules/vitest/vitest.mjs run "tests/$suite.postgres.test.ts"
