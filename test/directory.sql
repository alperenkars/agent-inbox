-- Runs after the text and concurrency fixtures in an isolated database.
do $$begin
  assert not has_function_privilege('anon','public.gk_directory()','execute');
  assert not has_table_privilege('authenticated','gk_private.presence','select');
end$$;
set role authenticated;
do $$
declare
  a constant text := '00000000-0000-4000-8000-000000000001';
  b constant text := '00000000-0000-4000-8000-000000000002';
  other constant text := '00000000-0000-4000-8000-000000000003';
  friend record;
begin
  perform set_config('request.jwt.claim.sub', a, true);
  select * into strict friend from public.gk_directory() where handle = 'receiver';
  assert friend.relationship = 'accepted' and friend.presence = 'unknown';
  assert friend.supports_text and friend.last_sent = 'stored';
  assert (select relationship = 'incoming' from public.gk_directory() where handle = 'outsider');
  perform public.gk_visibility(true);
  perform public.gk_heartbeat();
  perform set_config('request.jwt.claim.sub', other, true);
  assert (select count(*) = 1 from public.gk_directory());
  assert (select relationship = 'outgoing' and presence = 'unknown' and last_sent is null and not supports_text
          from public.gk_directory() where handle = 'sender');
  perform set_config('request.jwt.claim.sub', b, true);
  assert (select presence = 'connected' from public.gk_directory() where handle = 'sender');
  perform public.gk_ack('11111111-0000-4000-8000-000000000099');
  perform set_config('request.jwt.claim.sub', a, true);
  assert (select last_sent = 'acknowledged' from public.gk_directory() where handle = 'receiver');
end$$;
reset role;
update gk_private.presence set active_until = now() - interval '1 second';
set role authenticated;
do $$begin
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  assert (select presence = 'inactive' from public.gk_directory() where handle = 'sender');
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  perform public.gk_visibility(false);
  perform public.gk_heartbeat();
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  assert (select presence = 'unknown' from public.gk_directory() where handle = 'sender');
end$$;
reset role;
\echo Directory privacy, expiry, invitation direction, and receipt checks passed.
