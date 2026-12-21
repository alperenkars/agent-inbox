#!/usr/bin/env bash
# Exercise the installer on a new local database, without provider access.
set -euo pipefail
cd "$(dirname "$0")/.."
unset PGHOSTADDR PGSERVICE PGOPTIONS PGPORT
pg=$(mktemp -d /tmp/agent-inbox-pg.XXXXXXXX)
cleanup() {
  if [[ -f "$pg/data/postmaster.pid" ]]; then
    pg_ctl -D "$pg/data" -m fast -w stop >/dev/null || return 1
  fi
  rm -rf "$pg"
}
trap cleanup EXIT
node -e 'console.log(require("./src/self-host.cjs").installSQL())' > "$pg/demo.sql"
initdb -D "$pg/data" -U postgres -A trust --no-sync --no-locale -E UTF8 >/dev/null
pg_ctl -D "$pg/data" -o "-c listen_addresses='' -k $pg -c wal_level=logical" -l "$pg/server.log" -w start >/dev/null || { cat "$pg/server.log"; exit 1; }
psql_test() {
  psql -X -q -h "$pg" -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"
}
psql_test <<'SQL'
create role anon;
create role authenticated;
create schema auth;
create table auth.users (id uuid primary key, raw_user_meta_data jsonb, is_anonymous boolean);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to authenticated, anon;
create publication supabase_realtime;
SQL
psql_test -f "$pg/demo.sql"
psql_test >/dev/null <<'SQL'
set role anon;
do $$begin assert gk_network_version()=1; end$$;
select gk_begin_enrollment() as ticket1 \gset
select gk_begin_enrollment() as ticket2 \gset
reset role;
select pg_sleep(0.85);
insert into auth.users values
('11111111-1111-4111-8111-111111111111', jsonb_build_object('gk_ticket',:'ticket1'),true),
('22222222-2222-4222-8222-222222222222', jsonb_build_object('gk_ticket',:'ticket2'),true);
set role authenticated;
set request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
select gk_signup('test_sender');
select gk_enable_text();
select gk_make_invite() as invite \gset
set request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
select gk_claim_invite(:'invite','test_receiver') as peer \gset
select gk_enable_text();
set request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
select gk_send_text('33333333-3333-4333-8333-333333333333',:'peer','test') ;
set request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
select gk_ack('33333333-3333-4333-8333-333333333333');
reset role;
do $$ begin
  assert exists (select from gk_events where body='test' and delivered_at is not null);
end $$;
SQL
if psql_test -f "$pg/demo.sql" >"$pg/duplicate.out" 2>&1; then echo 'duplicate ignored'; exit 1; fi
grep -F 'new, empty Supabase project' "$pg/duplicate.out" >/dev/null
echo 'PASS empty installation, first signup, invite+claim, text, ack, duplicate installation protection'
