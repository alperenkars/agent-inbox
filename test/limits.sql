-- Local PostgreSQL fixture only. Must follow 009.
do $$begin
  assert current_setting('listen_addresses') = '';
  assert current_setting('unix_socket_directories') ~ '^/tmp/agent-inbox-pg\.[a-zA-Z0-9]+$';
  assert (select message_minute=20 and message_day=200 and contacts=50 and invites_day=20
    and codes_hour=10 and devices=10 and max_connections=3 and connections=200
    and events_month=100000 and database_bytes=500000000 and reported_percent=0
    from gk_private.limits);
  assert (select events = (select count(*) from gk_events
    where created_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')
    from gk_private.event_usage);
  assert not exists (select from pg_publication_tables where schemaname='gk_private');
  assert not has_function_privilege('anon','public.gk_report_usage(integer)','execute');
  assert not has_function_privilege('authenticated','public.gk_report_usage(integer)','execute');
  assert not has_function_privilege('authenticated','gk_private.assert_signup_open()','execute');
  assert not has_table_privilege('authenticated','gk_private.limits','select,insert,update,delete');
  assert not has_table_privilege('authenticated','gk_private.event_usage','select,insert,update,delete');
  assert not has_table_privilege('authenticated','gk_private.code_window','select,insert,update,delete');
  assert not has_table_privilege('anon','gk_private.limits','select,insert,update,delete');
  assert not has_table_privilege('anon','gk_private.event_usage','select,insert,update,delete');
end$$;

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$
  select md5('limits-' || n)::uuid
$$;
create function pg_temp.login(n integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub',pg_temp.uid(n)::text,true);
end$$;
create function pg_temp.reject(command text, expected text) returns void language plpgsql as $$
begin
  execute command;
  raise exception 'Expected %', expected;
exception when sqlstate 'PT429' then
  assert sqlerrm = expected, 'Unexpected rejection: ' || sqlerrm;
end$$;

begin;
insert into auth.users select pg_temp.uid(n) from generate_series(1,90) n;
update gk_private.signup_window set arrivals='{}';
set local role authenticated;
do $$begin
  perform pg_temp.login(1);
  assert gk_signup('limit1') = auth.uid();
  perform set_config('test.invite',gk_make_invite(),true);
  begin
    perform gk_report_usage(0);
    assert false, 'Client changed the global signup switch';
  exception when insufficient_privilege then null; end;
end$$;
reset role;
select gk_report_usage(80) as paused \gset
set local role authenticated;
do $$begin
  perform pg_temp.login(1);
  assert gk_signup('limit1') = auth.uid();
  perform pg_temp.login(2);
  perform pg_temp.reject('select gk_signup(''limit2'')','Signup paused');
  perform pg_temp.reject('select gk_claim_invite(current_setting(''test.invite''),''limit2'')','Signup paused');
  assert not exists(select from gk_profiles);
  assert gk_preview_invite(current_setting('test.invite')) = 'limit1';
end$$;
reset role;
do $$begin
  assert not exists(select from gk_private.device_profiles where device=pg_temp.uid(2));
  assert (select cardinality(arrivals) = 1 from gk_private.signup_window);
  perform gk_report_usage(79);
  update gk_private.limits set database_bytes=1;
  perform pg_temp.reject('select gk_private.assert_signup_open()','Signup paused');
  update gk_private.limits set database_bytes=default;
end$$;
set local role authenticated;
do $$
declare
  cid uuid;
  code text;
  link_id uuid := gen_random_uuid();
  body_id uuid := gen_random_uuid();
  row_version tid;
begin
  perform pg_temp.login(2);
  cid := gk_claim_invite(current_setting('test.invite'),'limit2');
  assert gk_claim_invite(current_setting('test.invite'),'limit2') = cid;
  perform set_config('test.contact',cid::text,true);
  perform gk_enable_text();
  perform pg_temp.login(3);
  perform gk_signup('limit3');
  perform gk_enable_text();
  perform pg_temp.login(1);
  perform set_config('test.other',gk_invite(pg_temp.uid(3))::text,true);
  code := gk_new_device_code();
  perform pg_temp.login(4);
  assert gk_link_device(code) = pg_temp.uid(1);
  perform pg_temp.login(3);
  perform gk_accept(current_setting('test.other')::uuid);
  perform pg_temp.login(1);
  perform gk_send(link_id,cid,'https://example.org');
  perform gk_send_text(body_id,cid,'body');
  perform pg_temp.login(4);
  for i in 3..20 loop
    perform gk_send_text(gen_random_uuid(),current_setting('test.other')::uuid,'paired device');
  end loop;
  perform pg_temp.reject('select gk_send_text(gen_random_uuid(),current_setting(''test.contact'')::uuid,''extra'')',
                         'Minute message limit reached');
  perform pg_temp.login(1);
  perform pg_temp.reject('select gk_send(gen_random_uuid(),current_setting(''test.contact'')::uuid,''https://example.org'')',
                         'Minute message limit reached');
  assert gk_send(link_id,cid,'https://example.org') = link_id;
  assert gk_send_text(body_id,cid,'body') = body_id;
  begin
    perform gk_send_text(body_id,cid,'conflict');
    assert false, 'Message ID conflict missed';
  exception when raise_exception then assert sqlerrm='Message ID conflict'; end;
  perform pg_temp.login(2);
  perform gk_ack(body_id);
  select ctid into strict row_version from gk_events where id=body_id and delivered_at is not null;
  perform gk_ack(body_id);
  assert (select ctid=row_version from gk_events where id=body_id);
end$$;
reset role;
-- Let one minute slot expire, then exercise the configurable self-host limit.
update gk_events set created_at=clock_timestamp()-interval '2 minutes'
  where sender=pg_temp.uid(1) and kind='link';
set local role authenticated;
do $$begin
  perform pg_temp.login(1);
  perform gk_send_text(gen_random_uuid(),current_setting('test.contact')::uuid,'elapsed minute');
  perform pg_temp.reject('select gk_send_text(gen_random_uuid(),current_setting(''test.contact'')::uuid,''extra'')',
                         'Minute message limit reached');
end$$;
reset role;
update gk_private.limits set message_minute=null;
set local role authenticated;
do $$begin
  perform pg_temp.login(1);
  for i in 22..200 loop
    perform gk_send_text(gen_random_uuid(),current_setting('test.contact')::uuid,'daily budget');
  end loop;
  assert (select count(*)=200 from gk_events where sender=auth.uid() and kind in ('text','link'));
  perform pg_temp.login(4);
  perform pg_temp.reject('select gk_send(gen_random_uuid(),current_setting(''test.contact'')::uuid,''https://example.org'')',
                         'Daily message limit reached');
end$$;
reset role;
update gk_events set created_at=clock_timestamp()-interval '25 hours'
  where sender=pg_temp.uid(1) and kind='link';
set local role authenticated;
do $$
declare token text;
begin
  perform pg_temp.login(1);
  perform gk_send_text(gen_random_uuid(),current_setting('test.contact')::uuid,'elapsed day');
  -- One link already redeemed and one direct request already accepted.
  for i in 3..20 loop token := gk_make_invite(); end loop;
  perform pg_temp.reject('select gk_make_invite()','Invite limit reached');
  perform pg_temp.login(5);
  perform gk_signup('limit5');
  perform pg_temp.login(4);
  perform pg_temp.reject('select gk_invite(pg_temp.uid(5))','Invite limit reached');
  assert not exists (select from gk_contacts where recipient=pg_temp.uid(5));
  perform pg_temp.login(1);
  for i in 6..13 loop
    token := gk_new_device_code();
    perform pg_temp.login(i);
    perform gk_link_device(token);
    perform pg_temp.login(1);
  end loop;
  token := gk_new_device_code();
  perform pg_temp.reject('select gk_new_device_code()','Device code limit reached');
  perform pg_temp.login(14);
  perform pg_temp.reject(format('select gk_link_device(%L)',token),'Device limit reached');
  perform pg_temp.login(1);
  assert gk_unlink_devices()=9;
  perform pg_temp.reject('select gk_new_device_code()','Device code limit reached');
end$$;
reset role;
\echo Rolling limits, linked-device budgets, mixed invitations, retries and code issuance passed.

-- Fill both sides of one address book to the real 50-contact threshold.
insert into gk_profiles select pg_temp.uid(n), 'limit'||n from generate_series(20,75) n;
insert into gk_contacts(requester,recipient,accepted)
  select pg_temp.uid(20), pg_temp.uid(n), true from generate_series(21,69) n;
set local role authenticated;
do $$
declare first_link text; second_link text; incoming uuid; outgoing uuid;
begin
  perform pg_temp.login(20);
  first_link := gk_make_invite();
  outgoing := gk_invite(pg_temp.uid(70));
  perform pg_temp.login(71);
  incoming := gk_invite(pg_temp.uid(20));
  perform pg_temp.login(72);
  second_link := gk_make_invite();
  perform pg_temp.login(20);
  perform gk_accept(incoming);
  assert (select count(*)=50 from gk_friends());
  assert gk_accept(incoming) = incoming;
  perform pg_temp.reject('select gk_invite(pg_temp.uid(73))','Contact limit reached');
  perform pg_temp.reject('select gk_make_invite()','Contact limit reached');
  perform pg_temp.reject(format('select gk_claim_invite(%L,''limit20'')',second_link),'Contact limit reached');
  perform pg_temp.login(70);
  perform pg_temp.reject(format('select gk_accept(%L)',outgoing),'Contact limit reached');
  perform pg_temp.login(73);
  perform pg_temp.reject('select gk_invite(pg_temp.uid(20))','Contact limit reached');
  perform pg_temp.login(76);
  perform pg_temp.reject(format('select gk_claim_invite(%L,''limit76'')',first_link),'Contact limit reached');
  assert not exists(select from gk_profiles);
  assert gk_preview_invite(first_link)='limit20';
end$$;
reset role;
\echo Contact limit and rollback for sender, recipient, pending requests and link redemption passed.

update gk_private.limits set events_month=10;
update gk_private.event_usage set events=7;
set local role authenticated;
do $$
declare cid uuid := current_setting('test.contact')::uuid; msg uuid := gen_random_uuid();
begin
  perform pg_temp.login(76);
  perform gk_signup('limit76');
  perform pg_temp.login(2);
  perform gk_send(msg,cid,'https://example.org');
  perform pg_temp.login(77);
  perform pg_temp.reject('select gk_signup(''limit77'')','Signup paused');
  perform pg_temp.login(2);
  perform gk_send(gen_random_uuid(),cid,'https://example.org');
  perform gk_send(gen_random_uuid(),cid,'https://example.org');
  assert gk_send(msg,cid,'https://example.org')=msg;
  perform pg_temp.reject('select gk_send(gen_random_uuid(),current_setting(''test.contact'')::uuid,''https://example.org'')',
                         'Network limit reached');
end$$;
reset role;
do $$begin
  assert (select events=10 from gk_private.event_usage);
  update gk_private.event_usage set month_utc=(month_utc - interval '1 month')::date;
end$$;
set local role authenticated;
do $$begin
  perform pg_temp.login(77);
  perform gk_signup('limit77');
  perform pg_temp.login(2);
  perform gk_send(gen_random_uuid(),current_setting('test.contact')::uuid,'https://example.org');
end$$;
reset role;
do $$begin assert (select events=1 from gk_private.event_usage); end$$;
rollback;
\echo Network signup pause at 80%, budget exhaustion, rollover and trusted reporting passed.

-- Competing authenticated sessions must recheck after the first commits.
create extension if not exists dblink;
insert into auth.users select pg_temp.uid(n) from generate_series(1,4) n;
insert into gk_profiles select pg_temp.uid(n), 'limit'||n from generate_series(1,4) n;
insert into gk_contacts(id,requester,recipient,accepted)
  select pg_temp.uid(100+n), pg_temp.uid(1), pg_temp.uid(n), n=2 from generate_series(2,4) n;
select dblink_connect('limits',format('host=%s port=%s dbname=postgres user=postgres',
  current_setting('unix_socket_directories'),current_setting('port'))) as connected \gset
select dblink_exec('limits','set role authenticated') as result \gset
create function pg_temp.race(actor integer, command text) returns void language plpgsql as $$
declare worker int;
begin
  perform dblink_exec('limits',format('set request.jwt.claim.sub=%L',pg_temp.uid(actor)));
  select pid into strict worker from dblink('limits','select pg_backend_pid()') as result(pid int);
  assert dblink_send_query('limits',command)=1;
  for i in 1..200 loop
    if pg_backend_pid() = any(pg_blocking_pids(worker)) then return; end if;
    perform pg_sleep(0.01);
  end loop;
  raise exception 'No contention for the final slot';
end$$;
create function pg_temp.check_race(expected text) returns void language plpgsql as $$
begin
  perform * from dblink_get_result('limits',false) as result(id uuid);
  assert position(expected in dblink_error_message('limits')) > 0;
  perform * from dblink_get_result('limits') as result(id uuid);
end$$;

begin;
set local role authenticated;
do $$begin
  perform pg_temp.login(1);
  for i in 1..20 loop perform gk_send(gen_random_uuid(),pg_temp.uid(102),'https://example.org'); end loop;
end$$;
reset role;
do $$begin
  perform pg_temp.race(1,format('select gk_send(gen_random_uuid(),%L,''https://example.org'')',pg_temp.uid(102)));
end$$;
commit;
do $$begin
  perform pg_temp.check_race('Minute message limit reached');
  assert (select count(*)=20 from gk_events where sender=pg_temp.uid(1));
end$$;

update gk_private.limits set contacts=2;
begin;
set local role authenticated;
do $$begin
  perform pg_temp.login(3);
  perform gk_accept(pg_temp.uid(103));
end$$;
reset role;
do $$begin
  perform pg_temp.race(4,format('select gk_accept(%L)',pg_temp.uid(104)));
end$$;
commit;
do $$begin
  perform pg_temp.check_race('Contact limit reached');
  assert (select count(*)=2 from gk_contacts where requester=pg_temp.uid(1) and accepted);
  assert (select not accepted from gk_contacts where id=pg_temp.uid(104));
  perform dblink_disconnect('limits');
end$$;
update gk_private.limits set contacts=default;
\echo Two-session races on final message and final shared contact passed.
