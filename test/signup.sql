-- Run only with test/sql.sh after migrations 006 through 008.
do $$begin
  assert current_setting('listen_addresses') = '';
  assert current_setting('unix_socket_directories') ~ '^/tmp/agent-inbox-pg\.[a-zA-Z0-9]+$';
  assert not has_function_privilege('anon','public.gk_signup(text)','execute');
  assert has_function_privilege('authenticated','public.gk_signup(text)','execute');
  assert not has_function_privilege('authenticated','public.gk_register(text)','execute');
  assert not has_table_privilege('authenticated','gk_private.signup_window','select,insert,update,delete');
  assert not has_table_privilege('anon','gk_private.signup_window','select,insert,update,delete');
  assert not has_table_privilege('authenticated','public.gk_profiles','insert,update,delete');
end$$;

insert into auth.users select md5('signup-test-' || n)::uuid from generate_series(1,54) n;
set role authenticated;
do $$
declare
  first_id uuid := md5('signup-test-1')::uuid;
  bad text;
  token text;
begin
  perform set_config('request.jwt.claim.sub','',true);
  begin
    perform gk_signup('no_user');
    assert false, 'Missing auth UID accepted';
  exception when insufficient_privilege then null; end;

  perform set_config('request.jwt.claim.sub',first_id::text,true);
  foreach bad in array array[null, '', 'x', repeat('a',25), '0x', 'İi', 'abcÖ', 'Hi',
      '@me', 'hello-there', E'hi\n', ' name', 'name '] loop
    begin
      perform gk_signup(bad);
      assert false, 'Invalid handle accepted';
    exception when invalid_parameter_value then null; end;
  end loop;
  assert gk_signup('a1') = first_id;
  assert gk_signup('a1') = first_id;
  assert (select count(*) = 1 and bool_and(id = first_id and handle = 'a1') from gk_profiles);
  assert not exists (select from gk_directory());
  assert not exists (select from gk_events);
  begin
    perform gk_signup('renamed');
    assert false, 'Existing profile renamed';
  exception when insufficient_privilege then null; end;
  token := gk_new_device_code();
  perform set_config('request.jwt.claim.sub',md5('signup-test-52')::uuid::text,true);
  assert gk_link_device(token) = first_id;
  begin
    perform gk_signup('another_owner');
    assert false, 'Linked device registered a second identity';
  exception when insufficient_privilege then null; end;
  assert gk_private.actor() = first_id;

  perform set_config('request.jwt.claim.sub',md5('signup-test-2')::uuid::text,true);
  begin
    perform gk_signup('a1');
    assert false, 'Claimed another account handle';
  exception when unique_violation then null; end;
  assert not exists (select from gk_profiles);
  assert gk_signup(repeat('x',24)) = auth.uid();
  for i in 3..49 loop
    perform set_config('request.jwt.claim.sub',md5('signup-test-' || i)::uuid::text,true);
    assert gk_signup('new_' || i) = auth.uid();
  end loop;
end$$;
reset role;
do $$begin
  assert (select cardinality(arrivals) = 49 from gk_private.signup_window);
end$$;

-- Two independent sessions compete for the final slot.
create extension if not exists dblink;
select dblink_connect('signup',format('host=%s port=%s dbname=postgres user=postgres',
  current_setting('unix_socket_directories'),current_setting('port'))) as connected \gset
select dblink_exec('signup','set role authenticated') as result \gset
select dblink_exec('signup',format('set request.jwt.claim.sub=%L',md5('signup-test-51')::uuid)) as result \gset
begin;
set local role authenticated;
do $$begin
  perform set_config('request.jwt.claim.sub',md5('signup-test-50')::uuid::text,true);
  assert gk_signup('new_50') = auth.uid();
end$$;
reset role;
do $$
declare worker int;
begin
  select pid into strict worker from dblink('signup','select pg_backend_pid()') as result(pid int);
  assert dblink_send_query('signup',$q$select gk_signup('new_51')$q$) = 1;
  for i in 1..200 loop
    if pg_backend_pid() = any(pg_blocking_pids(worker)) then return; end if;
    perform pg_sleep(0.01);
  end loop;
  raise exception 'Signups failed to contend for the last slot';
end$$;
commit;
do $$begin
  perform * from dblink_get_result('signup',false) as result(id uuid);
  assert dblink_error_message('signup') like '%Signup limit reached%';
  perform dblink_disconnect('signup');
  assert not exists (select from gk_private.device_profiles where device=md5('signup-test-51')::uuid);
  assert not exists (select from gk_profiles where handle='new_51');
end$$;

-- Signup refusals must not prevent retries or existing invitation flows.
set role authenticated;
do $$
declare
  token text;
  friend uuid;
  msg uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.sub',md5('signup-test-51')::uuid::text,true);
  begin
    perform gk_signup('new_51');
    assert false, 'Quota exceeded';
  exception when sqlstate 'PT429' then null; end;
  perform set_config('request.jwt.claim.sub',md5('signup-test-1')::uuid::text,true);
  assert gk_signup('a1') = auth.uid();
  perform gk_enable_text();
  token := gk_make_invite();
  perform set_config('request.jwt.claim.sub',md5('signup-test-2')::uuid::text,true);
  friend := gk_claim_invite(token,repeat('x',24));
  assert gk_claim_invite(token,repeat('x',24)) = friend;
  assert exists (select from gk_friends() where handle='a1' and contact=friend);
  assert gk_send_text(msg,friend,'signup test') = msg;
  token := gk_make_invite();
  perform set_config('request.jwt.claim.sub',md5('signup-test-53')::uuid::text,true);
  assert gk_claim_invite(token,'new_invited') is not null;
  assert exists (select from gk_profiles where handle='new_invited');
  assert not exists (select from gk_events where id=msg);
end$$;
reset role;

-- Expire exactly one slot and reuse it without a one-hour wait.
update gk_private.signup_window set arrivals[1] = clock_timestamp() - interval '61 minutes';
set role authenticated;
do $$begin
  perform set_config('request.jwt.claim.sub',md5('signup-test-51')::uuid::text,true);
  assert gk_signup('new_51') = auth.uid();
  perform set_config('request.jwt.claim.sub',md5('signup-test-54')::uuid::text,true);
  begin
    perform gk_signup('new_54');
    assert false, 'More than one slot expired';
  exception when sqlstate 'PT429' then null; end;
end$$;
reset role;
\echo Optional signup, ownership, invitation, quota and concurrent last-slot tests passed.
