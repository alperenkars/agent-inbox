#!/usr/bin/env bash
# Run in a private local cluster. Optional SQL files run after the base tests.
set -euo pipefail
unset PGHOSTADDR PGSERVICE PGOPTIONS PGPORT
cluster=$(mktemp -d /tmp/agent-inbox-pg.XXXXXXXX)
cleanup() {
  if [[ -f "$cluster/data/postmaster.pid" ]]; then
    pg_ctl -D "$cluster/data" -m fast -w stop >/dev/null || return 1
  fi
  rm -rf "$cluster"
}
trap cleanup EXIT
initdb -D "$cluster/data" -U postgres -A trust --no-sync --no-locale -E UTF8 >/dev/null
pg_ctl -D "$cluster/data" -o "-c listen_addresses='' -k $cluster -c wal_level=logical" \
  -l "$cluster/server.log" -w start >/dev/null || { cat "$cluster/server.log"; exit 1; }
run_sql() {
  psql -X -q -h "$cluster" -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"
}
run_sql -f "$(dirname "$0")/sql.sql"

# Separate sessions race on the same new message ID.
children=()
for i in {1..8}; do
  run_sql >/dev/null <<'SQL' &
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000001';
select gk_send_text('11111111-0000-4000-8000-000000000099',
                    (select contact from gk_friends() where handle = 'receiver'),
                    'concurrent retry');
SQL
  children+=("$!")
done
for pid in "${children[@]}"; do wait "$pid"; done
run_sql <<'SQL'
do $$begin
  if (select count(*) from gk_events where body = 'concurrent retry') <> 1 then
    raise exception 'Concurrent retry failed';
  end if;
end$$;
SQL
echo "PostgreSQL checks passed, including 8 concurrent retries."
for file in "$@"; do run_sql -f "$file"; done
