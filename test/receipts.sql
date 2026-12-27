-- Disposable SQL harness only. Profiles 1 and 2 are friends, 8 is linked to 1.
begin;
do $$begin
  assert current_setting('listen_addresses')='';
  assert current_setting('unix_socket_directories') ~ '^/tmp/agent-inbox-pg\.[a-zA-Z0-9]+$';
  assert not has_function_privilege('anon','public.gk_receive(uuid[])','execute');
  assert not has_function_privilege('anon','public.gk_set_auto(uuid,boolean)','execute');
  assert not has_function_privilege('anon','public.gk_auto_contacts()','execute');
  assert not has_function_privilege('anon','public.gk_model_pending(integer)','execute');
  assert not has_function_privilege('anon','public.gk_model_allowed(uuid)','execute');
  assert not has_function_privilege('authenticated','gk_private.model_candidates(integer,uuid)','execute');
  assert not has_table_privilege('authenticated','gk_private.auto_contacts','select,insert,update,delete');
  assert not has_table_privilege('authenticated','public.gk_events','update');
  assert not exists(select from pg_publication_tables where schemaname='gk_private');
end$$;
set local request.method='GET';
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
set local role authenticated;
select id as friendship from gk_contacts where accepted and '00000000-0000-4000-8000-000000000002' in (requester,recipient) \gset
select set_config('test.contact',:'friendship',true) as friend \gset
select gk_enable_text();
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select gk_send_text('11111111-0000-4000-8000-000000000300',:'friendship','prior to opt in') as first \gset
do $$declare
  a constant text:='00000000-0000-4000-8000-000000000001';
  stranger constant text:='00000000-0000-4000-8000-000000000003';
  linked constant text:='00000000-0000-4000-8000-000000000008';
  first constant uuid:='11111111-0000-4000-8000-000000000300';
  contact_id constant uuid:=current_setting('test.contact')::uuid;
begin
  assert gk_receive(array[first])=0,'sender must not acknowledge its own event';
  perform set_config('request.jwt.claim.sub',stranger,true);
  assert gk_receive(array[first])=0;
  begin
    perform gk_set_auto(contact_id,true);
    assert false,'stranger opted in';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub',linked,true);
  assert gk_private.actor()=a::uuid;
  assert not exists(select from gk_auto_contacts());
  assert not exists(select from gk_model_pending());
  begin
    perform gk_set_auto(contact_id,null);
    assert false,'implicit grant';
  exception when invalid_parameter_value then null; end;
  begin
    perform gk_receive(array_fill(first,array[101]));
    assert false,'unbounded batch';
  exception when invalid_parameter_value then null; end;
  begin
    perform gk_receive(array[[first],[first]]);
    assert false,'matrix';
  exception when invalid_parameter_value then null; end;
  assert gk_receive('{}')=0;
  assert gk_receive(array[first,first,gen_random_uuid()])=1;
  assert not gk_model_allowed(first);
  assert not exists(select from gk_model_pending());
  assert (select received_at is not null and delivered_at is null from gk_events where id=first);
  assert gk_set_auto(contact_id,true);
  perform set_config('request.jwt.claim.sub',a,true);
  assert gk_receive(array[first])=0;
  assert (select array_agg(id)=array[contact_id] from gk_auto_contacts() id);
  assert not gk_model_allowed(first),'historical messages never queued';
  assert not exists(select from gk_model_pending());
end$$;
reset role;
-- Avoid now()'s transaction-wide timestamp when simulating later sends.
insert into public.gk_events(id,sender,sender_handle,recipient,contact,kind,created_at,body,link)
  select ('11111111-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
    '00000000-0000-4000-8000-000000000002','receiver','00000000-0000-4000-8000-000000000001',
    :'friendship',kind,clock_timestamp(),case when kind='text' then 'new mail' end,
    case when kind='link' then 'https://example.org/' end
  from (values(301,'text'),(302,'link'),(303,'accepted'),(304,'invite'),(305,'text'),(306,'link')) q(n,kind);
insert into gk_private.rooms(profile) values ('00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002');
set local role authenticated;
do $$declare
  a constant text:='00000000-0000-4000-8000-000000000001';
  b constant text:='00000000-0000-4000-8000-000000000002';
  linked constant text:='00000000-0000-4000-8000-000000000008';
  contact_id constant uuid:=current_setting('test.contact')::uuid;
  ids uuid[];
begin
  select array_agg(id order by id) into ids from gk_events where id between
      '11111111-0000-4000-8000-000000000301' and '11111111-0000-4000-8000-000000000306';
  assert cardinality(ids)=6;
  assert not exists(select from gk_model_pending());
  assert not gk_model_allowed(ids[1]),'must receive before a model turn';
  assert gk_receive(ids[1:4])=4;
  assert gk_receive(ids[1:4])=0;
  assert gk_set_auto(contact_id,true);
  perform set_config('request.jwt.claim.sub',linked,true);
  assert gk_model_allowed(ids[1]) and gk_model_allowed(ids[2]);
  assert not gk_model_allowed(null);
  assert not gk_model_allowed(ids[3]) and not gk_model_allowed(ids[4]);
  assert (select array_agg(id)=ids[1:2] from gk_model_pending());
  assert (select count(*)=1 from gk_model_pending(1));
  assert not exists(select from gk_model_pending(0));
  assert not exists(select from gk_model_pending(-1));
  perform set_config('request.jwt.claim.sub',b,true);
  assert not exists(select from gk_auto_contacts()),'peer learned the grant';
  assert not exists(select from gk_model_pending());
  assert not gk_model_allowed(ids[1]);
  begin
    perform gk_ack(ids[1]);
    assert false,'sender set model ack';
  exception when raise_exception then assert sqlerrm='Unknown incoming event'; end;
  perform set_config('request.jwt.claim.sub',a,true);
end$$;
reset role;
do $$begin
  assert (select count(*)=2 and bool_and(revision=1) from gk_private.rooms),
    'batch and retry should wake each participant just once';
end$$;
-- Test relay fanout locally, without calling an external service.
create schema net;
create function net.http_post(url text,body jsonb,headers jsonb,timeout_milliseconds int)
returns bigint language plpgsql as $$begin
  assert url='https://relay.example.workers.dev/wake' and body='{}'::jsonb;
  assert headers->>'Authorization' ~ '^Bearer [0-9a-f]{64}$';
  return 1;
end$$;
update gk_private.relay set endpoint='https://relay.example.workers.dev';
insert into gk_private.connections(profile,device,session_id,listener,expires_at)
  select profile,profile,gen_random_uuid(),gen_random_uuid(),clock_timestamp()+interval '1 minute'
    from gk_private.rooms;
set local role authenticated;
do $$declare
  ids uuid[];
  received timestamptz;
  contact_id constant uuid:=current_setting('test.contact')::uuid;
begin
  select array_agg(id order by id) into ids from gk_events where id between
      '11111111-0000-4000-8000-000000000301' and '11111111-0000-4000-8000-000000000306';
  select received_at into strict received from gk_events where id=ids[1];
  perform gk_ack(ids[1]);
  perform gk_ack(ids[1]);
  assert (select received_at=received and delivered_at>=received from gk_events where id=ids[1]);
  assert not gk_model_allowed(ids[1]);
  assert (select array_agg(id)=array[ids[2]] from gk_model_pending());
  assert not gk_set_auto(contact_id,false);
  assert not gk_model_allowed(ids[2]),'queued consent revoked';
  assert not exists(select from gk_model_pending());
  assert gk_set_auto(contact_id,true);
  assert not gk_model_allowed(ids[2]),'re-enabled grant released an old message';
  perform gk_ack(ids[5]);
  assert (select received_at=delivered_at and delivered_at is not null from gk_events where id=ids[5]);
  assert gk_receive(ids)=1;
  assert gk_receive(ids)=0;
  assert not gk_model_allowed(ids[6]),'delayed receipt after re-enable';
end$$;
reset role;
do $$begin
  assert (select count(*)=3 and bool_and(cardinality(rooms)=2) from gk_private.wake_pass),
    'one combined wake for each real update';
end$$;
update gk_contacts set accepted=false where id=:'friendship';
set local role authenticated;
do $$begin
  assert not exists(select from gk_auto_contacts());
  begin
    perform gk_set_auto(current_setting('test.contact')::uuid,true);
    assert false,'non-friend opted in';
  exception when insufficient_privilege then null; end;
end$$;
rollback;
\echo Device receipts, replay, grant isolation, consent expiry, agent queue and batched wake passed.
