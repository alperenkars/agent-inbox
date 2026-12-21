-- Run only in test/sql.sh's disposable cluster, after 012.
begin;
do $$begin
  assert current_setting('listen_addresses')='';
  assert has_function_privilege('anon','public.gk_begin_verified_enrollment(text,text)','execute');
  assert not has_function_privilege('authenticated','public.gk_begin_verified_enrollment(text,text)','execute');
  assert not has_function_privilege('authenticated','gk_private.gk_claim_invite(text,text)','execute');
  assert not has_function_privilege('authenticated','gk_private.gk_link_device(text)','execute');
  assert not has_function_privilege('anon','gk_private.issue_enrollment(text,bytea)','execute');
  assert not has_table_privilege('anon','gk_private.enrollment_salt','select,update,delete,insert');
  assert not has_table_privilege('authenticated','gk_private.enrollment_intent','select,update,delete,insert');
end$$;

-- No raw address is persisted. Without a usable proxy header only global
-- and credential limits apply, never a shared "unknown" per-client bucket.
do $$
declare
  source bytea;
begin
  perform set_config('request.headers','{"x-forwarded-for":"bad"}',true);
  assert gk_private.enrollment_source() is null;
  perform set_config('request.headers','{"cf-connecting-ip":"1::2::3"}',true);
  assert gk_private.enrollment_source() is null;
  perform set_config('request.headers','{}',true);
  perform gk_begin_enrollment() from generate_series(1,4);
  assert not exists(select from gk_private.enrollment where source_tag is not null);
  perform set_config('request.headers','{"x-forwarded-for":" 192.0.2.1, 192.0.2.2"}',true);
  assert gk_private.enrollment_source()='192.0.2.1';
  perform set_config('request.headers','{"cf-connecting-ip":"2001:db8::1","x-forwarded-for":"192.0.2.1"}',true);
  assert gk_private.enrollment_source()='2001:db8::';
  perform gk_begin_enrollment();
  select source_tag into strict source from gk_private.enrollment where source_tag is not null;
  assert octet_length(source)=32;
  perform set_config('request.headers','{"cf-connecting-ip":"2001:db8::2"}',true);
  perform gk_begin_enrollment() from generate_series(1,2);
  begin
    perform gk_begin_enrollment();
    assert false,'four outstanding tickets on one IPv6 /64';
  exception when sqlstate 'PT429' then null; end;
  update gk_private.enrollment set redeemed=true;
  perform gk_begin_enrollment() from generate_series(1,3);
  update gk_private.enrollment set redeemed=true;
  begin
    perform gk_begin_enrollment();
    assert false,'seven tickets per source per minute';
  exception when sqlstate 'PT429' then null; end;
  -- The previous UTC day's tags also count in the rolling hour.
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '15 minutes',
    source_tag=(select sha256(uuid_send(salt)||convert_to('2001:db8::','UTF8')||
                date_send((clock_timestamp() at time zone 'UTC')::date-1)) from gk_private.enrollment_salt)
    where source_tag=source;
  for i in 1..2 loop
    perform gk_begin_enrollment() from generate_series(1,3);
    update gk_private.enrollment set redeemed=true;
  end loop;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '10 minutes';
  begin
    perform gk_begin_enrollment();
    assert false,'thirteen tickets per source per hour';
  exception when sqlstate 'PT429' then null; end;
  perform set_config('request.headers','{"cf-connecting-ip":"2001:db8:0:1::1"}',true);
  perform gk_begin_enrollment();
end$$;
rollback;

begin;
update gk_private.signup_window set arrivals='{}';
do $$
declare
  owner uuid:='00000000-0000-4000-8000-000000000001';
  device uuid:=gen_random_uuid();
  peer uuid:=gen_random_uuid();
  invite text;
  other text;
  code text;
  invite_digest text;
  device_digest text;
  t1 uuid;
  t2 uuid;
  contact uuid;
begin
  perform set_config('request.jwt.claim.sub',owner::text,true);
  invite:=public.gk_make_invite();
  other:=public.gk_make_invite();
  code:=public.gk_new_device_code();
  invite_digest:=encode(sha256(convert_to(invite,'UTF8')),'hex');
  device_digest:=encode(sha256(convert_to(code,'UTF8')),'hex');
  set local role anon;
  begin
    perform gk_begin_verified_enrollment('device',invite_digest);
    assert false,'wrong proof purpose';
  exception when insufficient_privilege then null; end;
  begin
    perform gk_begin_verified_enrollment('signup',invite_digest);
    assert false,'unsupported proof purpose';
  exception when insufficient_privilege then null; end;
  begin
    perform gk_begin_verified_enrollment('device','bad');
    assert false,'malformed code';
  exception when insufficient_privilege then null; end;
  begin
    perform gk_begin_verified_enrollment('invite',repeat('0',64));
    assert false,'unknown code';
  exception when insufficient_privilege then null; end;
  -- Distributed ordinary traffic cannot take the last ten slots.
  for i in 1..20 loop
    perform set_config('request.headers',json_build_object('cf-connecting-ip','192.0.2.'||i)::text,true);
    perform gk_begin_enrollment();
  end loop;
  begin
    perform gk_begin_enrollment();
    assert false,'reserved quota consumed by public requests';
  exception when sqlstate 'PT429' then null; end;
  t1:=gk_begin_verified_enrollment('invite',invite_digest);
  t2:=gk_begin_verified_enrollment('device',device_digest);
  begin
    perform gk_begin_verified_enrollment('invite',invite_digest);
    assert false,'duplicate pending invite';
  exception when sqlstate 'PT429' then null; end;
  reset role;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '2 seconds';
  insert into auth.users(id,raw_user_meta_data) values
     (peer,jsonb_build_object('gk_ticket',t1)),
     (device,jsonb_build_object('gk_ticket',t2));
  assert (select count(*)=2 from auth.users where id in(peer,device) and raw_user_meta_data='{}'::jsonb);
  begin
    insert into auth.users(id,raw_user_meta_data) values(gen_random_uuid(),jsonb_build_object('gk_ticket',t1));
    assert false,'ticket reused in another session';
  exception when insufficient_privilege then null; end;
  -- Trimming old tickets must preserve the binding.
  delete from gk_private.enrollment;
  set local role authenticated;
  perform set_config('request.jwt.claim.sub',peer::text,true);
  begin
    perform gk_signup('unguarded');
    assert false,'ordinary signup on an invite-bound session';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform gk_link_device(code);
    assert false,'different session and purpose';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform gk_claim_invite(other,'verified_peer');
    assert false,'valid but different invitation';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform gk_claim_invite(invite,'sender');
    assert false,'conflicting handle';
  exception when unique_violation then null; end;
  begin
    perform gk_signup('unguarded');
    assert false,'failed claim lost binding';
  exception when sqlstate 'PT409' then null; end;
  contact:=gk_claim_invite(invite,'verified_peer');
  assert contact is not null and gk_claim_invite(invite,'verified_peer')=contact;
  perform set_config('request.jwt.claim.sub',device::text,true);
  assert gk_link_device(code)=owner;
  assert gk_private.actor()=owner;
  reset role;
  assert not exists(select from gk_private.enrollment_intent);
  begin
    perform gk_begin_verified_enrollment('invite',invite_digest);
    assert false,'consumed invite';
  exception when insufficient_privilege then null; end;
  begin
    perform gk_begin_verified_enrollment('device',device_digest);
    assert false,'consumed code';
  exception when insufficient_privilege then null; end;
  -- Old 011 clients can still redeem a valid invite using ordinary tickets.
  t1:=gk_begin_enrollment();
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '2 seconds';
  peer:=gen_random_uuid();
  insert into auth.users(id,raw_user_meta_data) values(peer,jsonb_build_object('gk_ticket',t1));
  perform set_config('request.jwt.claim.sub',peer::text,true);
  assert gk_claim_invite(other,'legacy_peer') is not null;
end$$;
set constraints all immediate;
rollback;

-- Use fixture history to exercise each verified limit independently of
-- the ordinary quota and the per-code replay checks.
begin;
do $$
declare
  digest text;
  source bytea;
begin
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  perform set_config('request.headers','{"cf-connecting-ip":"192.0.2.3"}',true);
  digest:=encode(sha256(convert_to(gk_make_invite(),'UTF8')),'hex');
  perform gk_begin_enrollment();
  select source_tag into strict source from gk_private.enrollment;
  insert into gk_private.enrollment(source_tag,purpose,proof)
    select source,'device',sha256(uuid_send(gen_random_uuid())) from generate_series(1,12);
  begin
    perform gk_begin_verified_enrollment('invite',digest);
    assert false,'verified source exceeded twelve tickets per minute';
  exception when sqlstate 'PT429' then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '15 minutes';
  insert into gk_private.enrollment(source_tag,purpose,proof,issued_at)
    select source,'invite',sha256(uuid_send(gen_random_uuid())),clock_timestamp()-interval '15 minutes'
    from generate_series(1,18);
  begin
    perform gk_begin_verified_enrollment('invite',digest);
    assert false,'verified source exceeded thirty tickets per hour';
  exception when sqlstate 'PT429' then null; end;
  insert into gk_private.enrollment(issued_at)
    select clock_timestamp()-interval '10 minutes' from generate_series(1,119);
  begin
    perform gk_begin_enrollment();
    assert false,'ordinary tickets took the hourly reserve';
  exception when sqlstate 'PT429' then null; end;
  perform set_config('request.headers','{"cf-connecting-ip":"192.0.2.4"}',true);
  insert into gk_private.enrollment(purpose,proof)
    select 'device',sha256(uuid_send(gen_random_uuid())) from generate_series(1,30);
  begin
    perform gk_begin_verified_enrollment('invite',digest);
    assert false,'verified tickets bypassed combined minute limit';
  exception when sqlstate 'PT429' then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '15 minutes';
  insert into gk_private.enrollment(purpose,proof,issued_at)
    select 'device',sha256(uuid_send(gen_random_uuid())),clock_timestamp()-interval '10 minutes'
    from generate_series(1,120);
  begin
    perform gk_begin_verified_enrollment('invite',digest);
    assert false,'verified tickets bypassed combined hourly limit';
  exception when sqlstate 'PT429' then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '61 minutes';
  perform gk_begin_verified_enrollment('invite',digest);
  assert (select count(*)=1 from gk_private.enrollment);
end$$;
rollback;

begin;
do $$
declare
  credential text;
  digest text;
  ticket_id uuid;
  device uuid:=gen_random_uuid();
begin
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  credential:=gk_new_device_code();
  digest:=encode(sha256(convert_to(credential,'UTF8')),'hex');
  ticket_id:=gk_begin_verified_enrollment('device',digest);
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '2 seconds';
  perform gk_new_device_code();
  begin
    insert into auth.users(id,raw_user_meta_data) values(device,jsonb_build_object('gk_ticket',ticket_id));
    assert false,'code revoked after issuance';
  exception when insufficient_privilege then null; end;
  credential:=gk_make_invite();
  digest:=encode(sha256(convert_to(credential,'UTF8')),'hex');
  for i in 1..3 loop
    ticket_id:=gk_begin_verified_enrollment('invite',digest);
    update gk_private.enrollment set issued_at=clock_timestamp()-interval '2 minutes';
  end loop;
  begin
    perform gk_begin_verified_enrollment('invite',digest);
    assert false,'more than three tickets per credential per hour';
  exception when sqlstate 'PT429' then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '2 seconds' where ticket=ticket_id;
  insert into auth.users(id,raw_user_meta_data) values(device,jsonb_build_object('gk_ticket',ticket_id));
  update public.gk_invite_links set expires_at=clock_timestamp()-interval '1 minute' where token_hash=decode(digest,'hex');
  perform set_config('request.jwt.claim.sub',device::text,true);
  begin
    perform gk_claim_invite(credential,'expired_peer');
    assert false,'expired after Auth';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform gk_begin_verified_enrollment('invite',digest);
    assert false,'expired before Auth';
  exception when insufficient_privilege then null; end;
end$$;
rollback;
\echo Source quotas, reserved capacity, credential/UID binding, expiry and rolling upgrades passed.
