-- Only for test/sql.sh's disposable local PostgreSQL fixture.
do $$
begin
  assert current_setting('listen_addresses') = '';
  assert current_setting('unix_socket_directories') ~ '^/tmp/agent-inbox-pg\.[a-zA-Z0-9]+$';
  assert not has_function_privilege('anon','public.gk_new_device_code()','execute');
  assert not has_function_privilege('anon','public.gk_link_device(text)','execute');
  assert not has_function_privilege('anon','public.gk_unlink_devices()','execute');
  assert not has_function_privilege('anon','gk_private.actor()','execute');
  assert not has_function_privilege('authenticated','public.gk_register(text)','execute');
  assert not has_function_privilege('authenticated','gk_private.enroll_owner()','execute');
  assert not has_table_privilege('authenticated','gk_private.device_profiles','select,insert,update,delete');
  assert not has_table_privilege('authenticated','gk_private.device_codes','select,insert,update,delete');
  assert not has_table_privilege('anon','gk_private.device_codes','select');
  assert not exists (select from pg_publication_tables where schemaname='gk_private');
  assert (select count(*) = 3 from gk_private.device_profiles where device = profile);
end
$$;

insert into auth.users values
  ('00000000-0000-4000-8000-000000000005'),
  ('00000000-0000-4000-8000-000000000006'),
  ('00000000-0000-4000-8000-000000000007'),
  ('00000000-0000-4000-8000-000000000008');

set role authenticated;
do $$
declare
  a constant text := '00000000-0000-4000-8000-000000000001';
  b constant text := '00000000-0000-4000-8000-000000000002';
  outsider constant text := '00000000-0000-4000-8000-000000000003';
  device constant text := '00000000-0000-4000-8000-000000000004';
  other constant text := '00000000-0000-4000-8000-000000000005';
  spare constant text := '00000000-0000-4000-8000-000000000006';
  first_code text;
  token text;
  invite text;
  friend uuid;
  link_id uuid := gen_random_uuid();
  text_id uuid := gen_random_uuid();
  reply_id uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.sub',a,true);
  assert gk_private.actor() = auth.uid();
  first_code := gk_new_device_code();
  token := gk_new_device_code();
  assert token ~ '^[a-f0-9]{64}$' and token <> first_code;

  perform set_config('request.jwt.claim.sub',b,true);
  begin
    perform gk_link_device(token);
    assert false, 'Existing profile adopted a second identity';
  exception when raise_exception then assert sqlerrm='Device code unavailable'; end;
  perform set_config('request.jwt.claim.sub',device,true);
  assert not exists(select from gk_profiles);
  begin
    perform gk_link_device(first_code);
    assert false, 'Superseded code accepted';
  exception when raise_exception then assert sqlerrm='Device code unavailable'; end;
  begin
    perform gk_link_device(null);
    assert false, 'Null code accepted';
  exception when raise_exception then assert sqlerrm='Device code unavailable'; end;
  begin
    perform gk_new_device_code();
    assert false, 'Unregistered device issued a code';
  exception when raise_exception then assert sqlerrm='Profile owner required'; end;
  assert gk_link_device(token)=a::uuid;
  assert auth.uid()=device::uuid and gk_private.actor()=a::uuid;
  assert (select count(*)=1 and bool_and(id=a::uuid) from gk_profiles);
  assert (select count(*)=1 from gk_friends());
  select contact into strict friend from gk_friends() where handle='receiver';
  assert exists (select from gk_contacts where id=friend);
  assert exists (select from gk_events where body='concurrent retry');
  assert (select count(*)=2 from gk_directory());
  begin
    perform gk_new_device_code();
    assert false, 'Linked device issued a code';
  exception when raise_exception then assert sqlerrm='Profile owner required'; end;
  begin
    perform gk_unlink_devices();
    assert false, 'Linked device unlinked others';
  exception when raise_exception then assert sqlerrm='Profile owner required'; end;
  begin
    perform gk_register('bad');
    assert false, 'Direct enrollment permission expanded';
  exception when insufficient_privilege then null; end;

  perform set_config('request.jwt.claim.sub',other,true);
  begin
    perform gk_link_device(token);
    assert false, 'Code used twice';
  exception when raise_exception then assert sqlerrm='Device code unavailable'; end;

  perform set_config('request.jwt.claim.sub',b,true);
  token := gk_new_device_code();
  perform set_config('request.jwt.claim.sub',device,true);
  begin
    perform gk_link_device(token);
    assert false, 'Linked device adopted a different account';
  exception when raise_exception then assert sqlerrm='Device code unavailable'; end;
  perform gk_enable_text();
  perform gk_visibility(true);
  perform gk_heartbeat();
  assert gk_send(link_id,friend,'https://example.org/device')=link_id;
  assert gk_send_text(text_id,friend,'linked text')=text_id;
  assert gk_send_text(text_id,friend,'linked text')=text_id;
  assert (select count(*)=2 from gk_events where id in (link_id,text_id)
    and sender=a::uuid and recipient=b::uuid and sender_handle='sender' and delivered_at is null);
  begin
    perform gk_ack(text_id);
    assert false, 'Linked sender acknowledged own message';
  exception when raise_exception then assert sqlerrm='Unknown incoming event'; end;
  invite := gk_make_invite();
  assert gk_preview_invite(invite)='sender';

  perform set_config('request.jwt.claim.sub',b,true);
  assert (select presence='connected' from gk_directory() where handle='sender');
  perform gk_send_text(reply_id,friend,'reply from original account');
  perform set_config('request.jwt.claim.sub',device,true);
  perform gk_ack(reply_id);
  assert exists (select from gk_events where id=reply_id and delivered_at is not null);
  perform gk_visibility(false);

  perform set_config('request.jwt.claim.sub',outsider,true);
  assert not exists (select from gk_events where id in (text_id,link_id,reply_id));
  invite := gk_make_invite();
  perform set_config('request.jwt.claim.sub',device,true);
  begin
    perform gk_claim_invite(invite,'new_handle');
    assert false, 'Linked device created a second profile';
  exception when raise_exception then assert sqlerrm='This device already has a different handle'; end;
  assert gk_claim_invite(invite,'sender') is not null;
  assert exists(select from gk_friends() where handle='outsider');

  perform set_config('request.jwt.claim.sub',a,true);
  token := gk_new_device_code();
  perform set_config('request.jwt.claim.sub',other,true);
  assert gk_link_device(token)=a::uuid;
  perform set_config('request.jwt.claim.sub',a,true);
  token := gk_new_device_code();
  assert gk_unlink_devices()=2;
  assert gk_unlink_devices()=0;
  assert exists (select from gk_events where id=text_id);
  perform set_config('request.jwt.claim.sub',spare,true);
  begin
    perform gk_link_device(token);
    assert false, 'Unlink left a pending code valid';
  exception when raise_exception then assert sqlerrm='Device code unavailable'; end;
  perform set_config('request.jwt.claim.sub',other,true);
  assert not exists (select from gk_profiles);
  assert not exists (select from gk_contacts);
  perform set_config('request.jwt.claim.sub',device,true);
  assert not exists (select from gk_directory());
  assert not exists (select from gk_events);
  begin
    perform gk_send_text(gen_random_uuid(),friend,'revoked device');
    assert false, 'Revoked device sent a message';
  exception when raise_exception then assert sqlerrm='Accepted friendship required'; end;
end
$$;
reset role;

-- Check hashed storage and the server-side clock without waiting five minutes.
begin;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select set_config('test.token',gk_new_device_code(),true) as dummy \gset
reset role;
do $$begin
  assert exists(select from gk_private.device_codes
    where code_hash=sha256(convert_to(current_setting('test.token'),'UTF8'))
      and expires_at between clock_timestamp()+interval '4 minutes 50 seconds'
                         and clock_timestamp()+interval '5 minutes');
  update gk_private.device_codes set expires_at=clock_timestamp()-interval '1 second';
end$$;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000006';
do $$begin
  begin
    perform gk_link_device(current_setting('test.token'));
    assert false, 'Expired device code accepted';
  exception when raise_exception then assert sqlerrm='Device code unavailable'; end;
end$$;
rollback;
\echo Device code expiry, permissions, RLS, messaging and revocation passed.

-- Local fixture only. dblink is used solely by these tests to open a second
-- backend on the same isolated Unix socket. The migration has no extensions.
create extension dblink;
select dblink_connect('worker',format('host=%s port=%s dbname=postgres user=postgres',
  current_setting('unix_socket_directories'),current_setting('port'))) as connected \gset
select backend_pid as worker_pid from dblink('worker','select pg_backend_pid()') as x(backend_pid int) \gset
select set_config('test.worker', :'worker_pid',false) as worker \gset
select dblink_exec('worker','set role authenticated') as worker \gset
create function pg_temp.wait_for_conflict() returns void language plpgsql as $$
begin
  for i in 1..200 loop
    if pg_backend_pid() = any(pg_blocking_pids(current_setting('test.worker')::integer)) then return; end if;
    perform pg_sleep(0.01);
  end loop;
  raise exception 'Expected two enrollment paths to contend for the same identity';
end$$;

-- Profile registration wins. The linked device insertion must wait and fail.
set role authenticated;
set request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select gk_new_device_code() as token, gk_make_invite() as invite \gset
reset role;
select dblink_exec('worker',$$set request.jwt.claim.sub='00000000-0000-4000-8000-000000000007'$$) as worker \gset
begin;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000007';
select gk_claim_invite(:'invite','race_winner') as new_contact \gset
reset role;
select dblink_send_query('worker',format('select gk_link_device(%L)',:'token')) as started \gset
select pg_temp.wait_for_conflict();
commit;
do $$begin
  perform * from dblink_get_result('worker',false) as result(id uuid);
  assert dblink_error_message('worker') like '%Device code unavailable%';
  perform * from dblink_get_result('worker') as result(id uuid);
  assert exists(select from gk_private.device_profiles where device='00000000-0000-4000-8000-000000000007'
      and profile=device);
end$$;

-- Device linking wins. The competing invitation cannot create a raw profile.
set role authenticated;
select gk_make_invite() as invite \gset
reset role;
select dblink_exec('worker',$$set request.jwt.claim.sub='00000000-0000-4000-8000-000000000008'$$) as worker \gset
begin;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000008';
select gk_link_device(:'token') as owner_id \gset
reset role;
select dblink_send_query('worker',format('select gk_claim_invite(%L,%L)',:'invite','race_loser')) as started \gset
select pg_temp.wait_for_conflict();
commit;
do $$begin
  perform * from dblink_get_result('worker',false) as result(id uuid);
  assert dblink_error_message('worker') like '%Device already registered%';
  assert not exists(select from gk_profiles where id='00000000-0000-4000-8000-000000000008');
  assert exists(select from gk_private.device_profiles where device='00000000-0000-4000-8000-000000000008'
    and profile='00000000-0000-4000-8000-000000000001');
  perform dblink_disconnect('worker');
end$$;
\echo Concurrent profile registration and linking passed in both directions.
