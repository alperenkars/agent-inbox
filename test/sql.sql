-- Fixtures for test/sql.sh. Only run in its clean, disposable local cluster.
create role anon;
create role authenticated;
create schema auth;
create table auth.users (id uuid primary key, is_anonymous boolean default true, raw_user_meta_data jsonb);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to authenticated, anon;
create publication supabase_realtime;

\ir ../backend/001_inbox.sql
\ir ../backend/002_invites.sql
\ir ../backend/003_friends.sql
\ir ../backend/004_owner.sql

insert into auth.users values
  ('00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002'),
  ('00000000-0000-4000-8000-000000000003'),
  ('00000000-0000-4000-8000-000000000004');
insert into gk_profiles values
  ('00000000-0000-4000-8000-000000000001', 'sender'),
  ('00000000-0000-4000-8000-000000000003', 'outsider');

-- Establish a real invitation and a stored link before applying the migration.
set role authenticated;
do $$
declare
  token text;
  contact_id uuid;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
  token := gk_make_invite();
  assert gk_preview_invite(token) = 'sender';
  begin
    perform gk_claim_invite(token, 'sender');
    assert false, 'Inviter claimed their own link';
  exception when raise_exception then assert sqlerrm = 'Invite unavailable'; end;
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
  contact_id := gk_claim_invite(token, 'receiver');
  assert gk_claim_invite(token, 'receiver') = contact_id;
  assert gk_preview_invite(token) is null;
  assert (select count(*) from gk_events where kind = 'accepted' and contact = contact_id) = 1;
  perform gk_send('11111111-0000-4000-8000-000000000001', contact_id, 'https://example.org/legacy');
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000004', true);
  begin
    perform gk_claim_invite(token, 'second_claim');
    assert false, 'Another user reused an accepted invitation';
  exception when raise_exception then assert sqlerrm = 'Invite unavailable'; end;
  assert not exists (select from gk_profiles);
  assert not exists (select from gk_friends());
end
$$;
reset role;

-- Expire a fresh invitation on the server without waiting for its 24-hour TTL.
begin;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000000001';
select set_config('test.expired', gk_make_invite(), true) as expired_token \gset
reset role;
update gk_invite_links set expires_at = now() - interval '1 second'
  where token_hash = sha256(convert_to(:'expired_token', 'UTF8'));
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000000004';
do $$
declare
  token text := current_setting('test.expired');
begin
  assert gk_preview_invite(token) is null;
  begin
    perform gk_claim_invite(token, 'expired_user');
    assert false, 'Expired invitation accepted';
  exception when raise_exception then assert sqlerrm = 'Invite unavailable'; end;
  assert not exists (select from gk_profiles);
  assert not exists (select from gk_friends());
end
$$;
rollback;

\ir ../backend/005_text.sql
do $$
begin
  assert exists (select from gk_events where link = 'https://example.org/legacy' and body is null);
  assert exists (select from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'gk_events');
  assert not has_function_privilege('anon', 'gk_send_text(uuid,uuid,text)', 'execute');
  assert not has_function_privilege('anon', 'gk_enable_text()', 'execute');
  assert not has_table_privilege('authenticated', 'gk_text_clients', 'select');
  assert not has_table_privilege('authenticated', 'gk_text_clients', 'insert');
  assert not has_table_privilege('authenticated', 'gk_events', 'update');
end
$$;

set role authenticated;
do $$
declare
  sender_id constant text := '00000000-0000-4000-8000-000000000001';
  receiver_id constant text := '00000000-0000-4000-8000-000000000002';
  outsider_id constant text := '00000000-0000-4000-8000-000000000003';
  message_id constant uuid := '11111111-0000-4000-8000-000000000002';
  reply_id constant uuid := '11111111-0000-4000-8000-000000000003';
  reply constant text := 'Mesajın ulaştı, görüşürüz 👋';
  content constant text := E'  Çetin, iyi günler 👋\r\n\t2026  ';
  friend uuid;
  pending uuid;
  invalid text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000004', true);
  begin
    perform gk_enable_text();
    assert false, 'Unregistered client enabled text';
  exception when raise_exception then assert sqlerrm = 'Registered profile required'; end;

  perform set_config('request.jwt.claim.sub', sender_id, true);
  select contact into strict friend from gk_friends() where handle = 'receiver';
  perform gk_enable_text();
  begin
    perform gk_send_text(message_id, friend, content);
    assert false, 'Legacy recipient was allowed';
  exception when raise_exception then assert sqlerrm = 'Recipient needs a text-capable client'; end;

  perform set_config('request.jwt.claim.sub', receiver_id, true);
  perform gk_enable_text();
  perform gk_enable_text();
  perform set_config('request.jwt.claim.sub', sender_id, true);
  foreach invalid in array array[null, '', E' \r\n\t', U&'\00A0\2004\FEFF', repeat('🎉', 4001),
                                 'a' || chr(1), 'b' || chr(127), 'c' || chr(159), U&'d\202E'] loop
    begin
      perform gk_send_text(message_id, friend, invalid);
      assert false, 'Invalid message accepted';
    exception when check_violation then null; end;
  end loop;
  assert gk_send_text(message_id, friend, content) = message_id;
  assert gk_send_text(message_id, friend, content) = message_id;
  assert (select count(*) from gk_events where kind = 'text') = 1;
  assert exists (select from gk_events where id = message_id and body = content and link is null
    and sender = sender_id::uuid and sender_handle = 'sender' and recipient = receiver_id::uuid
    and delivered_at is null);
  begin
    perform gk_send_text(message_id, friend, content || 'changed');
    assert false, 'Message was silently changed';
  exception when raise_exception then assert sqlerrm = 'Message ID conflict'; end;
  begin
    perform gk_send(message_id, friend, 'https://example.org/not-a-text');
    assert false, 'Cross-kind collision was allowed';
  exception when raise_exception then assert sqlerrm = 'Message ID conflict'; end;
  begin
    perform gk_ack(message_id);
    assert false, 'Sender forged a receipt';
  exception when raise_exception then assert sqlerrm = 'Unknown incoming event'; end;
  perform gk_send(gen_random_uuid(), friend, 'https://example.org/after');

  perform set_config('request.jwt.claim.sub', outsider_id, true);
  assert not exists (select from gk_events);
  assert not exists (select from gk_friends());
  begin
    insert into gk_events(sender,sender_handle,recipient,contact,kind,body)
      values(sender_id::uuid,'sender',receiver_id::uuid,friend,'text','forged');
    assert false, 'Third party forged the sender';
  exception when insufficient_privilege then null; end;
  begin
    perform gk_send_text(gen_random_uuid(), friend, 'forged');
    assert false, 'Third party sent into a private contact';
  exception when raise_exception then assert sqlerrm = 'Accepted friendship required'; end;
  begin
    perform gk_ack(message_id);
    assert false, 'Third party forged a receipt';
  exception when raise_exception then assert sqlerrm = 'Unknown incoming event'; end;
  pending := gk_invite(sender_id::uuid);
  begin
    perform gk_send_text(gen_random_uuid(), pending, 'pending contact');
    assert false, 'Pending contact sent a message';
  exception when raise_exception then assert sqlerrm = 'Accepted friendship required'; end;

  perform set_config('request.jwt.claim.sub', receiver_id, true);
  assert (select count(*) from gk_events where kind = 'text' and body = content) = 1;
  perform gk_ack(message_id);
  perform gk_ack(message_id);
  assert exists (select from gk_events where id = message_id and delivered_at is not null);
  begin
    perform gk_send_text(message_id, friend, content);
    assert false, 'Sender collision was allowed';
  exception when raise_exception then assert sqlerrm = 'Message ID conflict'; end;
  perform gk_send_text(gen_random_uuid(), friend, repeat('🎉', 4000));
  assert exists (select from gk_events where char_length(body) = 4000 and sender_handle = 'receiver');
  assert gk_send_text(reply_id, friend, reply) = reply_id;
  begin
    perform gk_ack(reply_id);
    assert false, 'Reply author acknowledged their own reply';
  exception when raise_exception then assert sqlerrm = 'Unknown incoming event'; end;

  perform set_config('request.jwt.claim.sub', outsider_id, true);
  assert not exists (select from gk_events where contact = friend);
  begin
    perform gk_ack(reply_id);
    assert false, 'Outsider acknowledged a private reply';
  exception when raise_exception then assert sqlerrm = 'Unknown incoming event'; end;

  perform set_config('request.jwt.claim.sub', sender_id, true);
  assert exists (select from gk_events where id = reply_id and kind = 'text' and body = reply
    and sender = receiver_id::uuid and sender_handle = 'receiver' and recipient = sender_id::uuid
    and contact = friend and delivered_at is null);
  perform gk_ack(reply_id);
  perform set_config('request.jwt.claim.sub', receiver_id, true);
  assert exists (select from gk_events where id = reply_id and delivered_at is not null);
  perform set_config('request.jwt.claim.sub', outsider_id, true);
  assert not exists (select from gk_events where id in (message_id, reply_id));
end
$$;
reset role;

-- Loss of the receiver capability must not turn an already delivered retry
-- into a new error. Roll back the simulated downgrade for subsequent tests.
begin;
delete from gk_text_clients where user_id = '00000000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000000001';
do $$
declare
  sent gk_events;
begin
  select * into strict sent from gk_events where id = '11111111-0000-4000-8000-000000000002';
  assert gk_send_text(sent.id, sent.contact, sent.body) = sent.id;
  assert (select delivered_at from gk_events where id = sent.id) = sent.delivered_at;
end
$$;
rollback;
