begin;
create schema net;
create function net.http_post(url text,body jsonb,headers jsonb,timeout_milliseconds int)
returns bigint language plpgsql as $$begin
  assert url='https://relay.example.workers.dev/wake' and body='{}'::jsonb;
  assert headers->>'Authorization' ~ '^Bearer [0-9a-f]{64}$';
  perform set_config('test.wake',substr(headers->>'Authorization',8),true);
  return 1;
end$$;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
do $$declare
  slot uuid:=gen_random_uuid();
  token text;
  consumed jsonb;
  session_claim text:=json_build_object('session_id',gen_random_uuid())::text;
begin
  assert current_setting('listen_addresses')='';
  assert not has_table_privilege('authenticated','gk_private.rooms','select');
  assert not has_function_privilege('anon','public.gk_stream_ticket(uuid)','execute');
  assert not has_function_privilege('authenticated','public.gk_redeem_stream(text)','execute');
  perform set_config('request.jwt.claims',session_claim,true);
  assert gk_connection(slot);
  assert gk_stream_ticket(slot)='poll','relay is opt-in';
  assert gk_stream_revision(slot)=0;
  update gk_events set delivered_at=clock_timestamp() where body='concurrent retry';
  assert gk_stream_revision(slot)=1;
  update gk_private.relay set endpoint='https://relay.example.workers.dev';
  perform set_config('request.jwt.claims',json_build_object('session_id',gen_random_uuid())::text,true);
  assert gk_stream_revision(slot) is null;
  begin
    perform gk_stream_ticket(slot);
    assert false,'different session';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claims',session_claim,true);
  token:=gk_stream_ticket(slot);
  consumed:=gk_redeem_stream(token);
  assert consumed->>'listener'=slot::text and consumed->>'room'<>auth.uid()::text;
  assert gk_redeem_stream(token) is null;
  update gk_events set delivered_at=clock_timestamp() where body='concurrent retry';
  token:=current_setting('test.wake');
  assert gk_redeem_wake(token)=jsonb_build_array(consumed->>'room');
  assert gk_redeem_wake(token) is null;
  token:=gk_stream_ticket(slot);
  update gk_private.stream_pass set expires_at=now()-interval '1 minute';
  assert gk_redeem_stream(token) is null;
  token:=gk_stream_ticket(slot);
  assert gk_connection(slot,true);
  assert gk_stream_revision(slot) is null;
  assert gk_redeem_stream(token) is null;
end $$;
rollback;
\echo Stream ticket isolation, single-use, expiry, lease release and signal delivery passed.
