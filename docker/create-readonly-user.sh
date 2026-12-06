#!/usr/bin/env bash
# Creates the read-only role ml-worker's agent tools use (DATABASE_URL_READONLY).
# Run once after the db container is up and migrations have run. Safe to re-run.
#
# The role may only SELECT the library tables the agent reads. Keep it that way:
# never grant User, Account or RefreshToken. A new table the agent must read goes
# in TABLES below.
set -euo pipefail

# Values from the environment win; docker/.env fills in the rest; then defaults.
CLI_USER="${POSTGRES_USER:-}"
CLI_DB="${POSTGRES_DB:-}"
ENV_FILE="$(dirname "$0")/.env"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi

DB_USER="${CLI_USER:-${POSTGRES_USER:-postgres}}"
DB_NAME="${CLI_DB:-${POSTGRES_DB:-rightsave}}"
CONTAINER="${DB_CONTAINER:-rightsave-db}"

# ON_ERROR_STOP makes psql exit non-zero on the first failed statement, so a
# missing table fails the script instead of printing "ready" with no grants.
docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" \
  -v db="$DB_NAME" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ml_readonly') THEN
    CREATE ROLE ml_readonly WITH LOGIN PASSWORD 'ml_readonly';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE :"db" TO ml_readonly;
GRANT USAGE ON SCHEMA public TO ml_readonly;

-- TABLES: one statement per table, so a missing table names itself in the error.
GRANT SELECT ON "Content" TO ml_readonly;
GRANT SELECT ON "Collection" TO ml_readonly;
GRANT SELECT ON "ContentCollection" TO ml_readonly;
SQL

echo "ml_readonly ready"
