-- Only on the disposable cluster from test/sql.sh.
do $$begin
  assert current_setting('listen_addresses') = '';
  assert current_setting('unix_socket_directories') ~ '^/tmp/agent-inbox-pg\.[a-zA-Z0-9]+$';
  assert not has_function_privilege('anon','public.gk_connection(uuid,boolean)','execute');
  assert not has_function_privilege('authenticated','gk_private.active_connections()','execute');
  assert not has_table_privilege('authenticated','gk_private.connections','select,insert,update,delete');
  assert not has_table_privilege('anon','gk_private.connections','select,insert,update,delete');
  assert not exists (select from pg_publication_tables where schemaname='gk_private');
  assert gk_private.active_connections()=0;
end$$;
begin;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
do $$
declare
  owner constant text := '00000000-0000-4000-8000-000000000001';
  device constant text := '00000000-0000-4000-8000-000000000008';
  slot uuid := gen_random_uuid();
  next_slot uuid := gen_random_uuid();
  session_claim text := json_build_object('session_id',gen_random_uuid())::text;
begin
  begin
    perform gk_connection(slot);
    assert false, 'Session ID required';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims',session_claim,true);
  assert not gk_private.can_stream();
  assert not exists(select from gk_events);
  perform set_config('request.method','GET',true);
  assert exists(select from gk_events where body='concurrent retry');
  perform set_config('request.method','',true);
  assert gk_connection(slot);
  assert gk_connection(slot);
  assert gk_private.can_stream();
  assert exists(select from gk_events where body='concurrent retry');
  assert not exists(select from gk_events where sender<>owner::uuid and recipient<>owner::uuid);
  perform set_config('request.jwt.claims',json_build_object('session_id',gen_random_uuid())::text,true);
  assert not gk_private.can_stream(), 'Second session inherited the first lease';
  assert not gk_connection(slot,true);
  assert not gk_connection(slot);
  assert gk_connection(next_slot);
  perform set_config('request.jwt.claim.sub',device,true);
  assert gk_private.actor()=owner::uuid;
  assert not gk_private.can_stream();
  assert not gk_connection(next_slot,true);
  assert gk_connection(gen_random_uuid());
  assert not gk_connection(gen_random_uuid()), 'Fourth listener accepted';
  assert gk_private.can_stream();
  assert exists(select from gk_events where body='concurrent retry');
  perform set_config('request.jwt.claim.sub',owner,true);
  assert not gk_connection(gen_random_uuid()), 'Linked devices use the same quota';
  assert gk_connection(next_slot,true);
  assert not gk_connection(next_slot,true);
  assert gk_connection(gen_random_uuid());
  assert gk_unlink_devices()>=1;
  assert gk_connection(gen_random_uuid()), 'Revocation should release its slot';
  perform set_config('request.jwt.claim.sub',device,true);
  assert not gk_private.can_stream();
  begin
    perform gk_connection(gen_random_uuid());
    assert false, 'Revoked device reclaimed a slot';
  exception when insufficient_privilege then null; end;
end$$;
reset role;
do $$begin
  assert gk_private.active_connections()=3;
  assert not exists(select from gk_private.connections where expires_at>clock_timestamp()+interval '90 seconds');
  update gk_private.connections set expires_at=clock_timestamp()-interval '1 second';
  assert gk_private.active_connections()=0;
end$$;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
do $$begin
  perform set_config('request.jwt.claims',json_build_object('session_id',gen_random_uuid())::text,true);
  assert gk_connection(gen_random_uuid()), 'Expired slots must be reusable';
end$$;
reset role;
do $$begin
  assert (select count(*)=1 from gk_private.connections);
end$$;
rollback;

-- A second backend waits on the profile row and rechecks the count after commit.
create extension if not exists dblink;
select dblink_connect('third',format('host=%s port=%s dbname=postgres user=postgres',
  current_setting('unix_socket_directories'),current_setting('port'))) as connected \gset
select dblink_exec('third','set role authenticated') as result \gset
select dblink_exec('third',$$set request.jwt.claim.sub='00000000-0000-4000-8000-000000000001'$$) as result \gset
select dblink_exec('third',format('set request.jwt.claims=%L',json_build_object('session_id',gen_random_uuid())::text)) as result \gset
begin;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
do $$begin
  perform set_config('request.jwt.claims',json_build_object('session_id',gen_random_uuid())::text,true);
  for i in 1..3 loop assert gk_connection(gen_random_uuid()); end loop;
end$$;
reset role;
do $$
declare worker int;
begin
  select pid into strict worker from dblink('third','select pg_backend_pid()') as result(pid int);
  assert dblink_send_query('third','select gk_connection(gen_random_uuid())')=1;
  for i in 1..200 loop
    if pg_backend_pid() = any(pg_blocking_pids(worker)) then return; end if;
    perform pg_sleep(0.01);
  end loop;
  raise exception 'Connection requests failed to contend for the third slot';
end$$;
commit;
do $$begin
  assert (select acquired=false from dblink_get_result('third') as result(acquired boolean));
  perform dblink_disconnect('third');
  assert gk_private.active_connections()=3;
  delete from gk_private.connections;
end$$;
\echo Session, linked-device, RLS, expiry, release and concurrent listener checks passed.

-- Check the default network gate and recovery independently of other counters.
begin;
update gk_private.limits set database_bytes=null, events_month=null, reported_percent=0;
insert into gk_private.connections(profile,device,session_id,listener,expires_at)
  select id,id,gen_random_uuid(),gen_random_uuid(),now()+interval '1 minute'
    from public.gk_profiles cross join generate_series(1,3) n limit 159;
do $$begin
  assert gk_private.active_connections()=159;
  perform gk_private.assert_signup_open();
  insert into gk_private.connections(profile,device,session_id,listener,expires_at)
    select id,id,gen_random_uuid(),gen_random_uuid(),now()+interval '1 minute'
      from public.gk_profiles p
      where (select count(*) from gk_private.connections where profile=p.id)<3 limit 1;
  assert gk_private.active_connections()=160;
  begin
    perform gk_private.assert_signup_open();
    assert false, '80% of network slots must pause signup';
  exception when sqlstate 'PT429' then assert sqlerrm='Signup paused'; end;
  update gk_private.connections set expires_at=now()-interval '1 second';
  perform gk_private.assert_signup_open();
end$$;
update gk_private.limits set connections=1, max_connections=1;
set local role authenticated;
do $$
declare slot uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claims',json_build_object('session_id',gen_random_uuid())::text,true);
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  assert gk_connection(slot);
  assert gk_connection(slot);
  assert not gk_connection(gen_random_uuid());
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  assert not gk_connection(gen_random_uuid()), 'Network cap exceeded';
end$$;
rollback;
\echo Network capacity and 80% signup gate passed.
