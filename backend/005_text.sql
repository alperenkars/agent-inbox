-- Only clients that can render the body may receive text. Older Claude clients
-- could acknowledge an unknown event without displaying its contents.
begin;

alter table public.gk_events
  add column body text,
  drop constraint gk_events_kind_check,
  add constraint gk_events_kind_check check (kind in ('invite', 'accepted', 'link', 'text')),
  add constraint gk_events_body_check check (
    (kind = 'text') = (body is not null) and
    (body is null or (
      char_length(body) between 1 and 4000 and
      -- Require a non-whitespace character, including in C-locale databases.
      body collate "C" ~ U&'[^\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]' and
      -- Keep tabs and line endings. Exclude C0/C1 and bidi control characters.
      body collate "C" !~ U&'[\0001-\0008\000B\000C\000E-\001F\007F-\009F\061C\200E\200F\202A-\202E\2066-\2069]'
    ))
  );

create table public.gk_text_clients (
  user_id uuid primary key references auth.users on delete cascade
);
alter table public.gk_text_clients enable row level security;
revoke all on public.gk_text_clients from public, anon, authenticated;

create function public.gk_enable_text() returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
begin
  if not exists (select from public.gk_profiles where id = me) then
    raise exception 'Registered profile required';
  end if;
  insert into public.gk_text_clients (user_id) values (me) on conflict do nothing;
end
$$;

create function public.gk_send_text(p_id uuid, p_contact uuid, p_body text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  peer uuid;
begin
  select case when requester = me then recipient else requester end into peer
    from public.gk_contacts
    where id = p_contact and accepted and me in (requester, recipient);
  if peer is null then
    raise exception 'Accepted friendship required';
  end if;

  insert into public.gk_events (id, sender, sender_handle, recipient, contact, kind, body)
    select p_id, me, handle, peer, p_contact, 'text', p_body
    from public.gk_profiles
    where id = me and exists (select from public.gk_text_clients where user_id = peer)
    on conflict (id) do nothing;

  -- A retry is valid even if the recipient has since stopped receiving text.
  if found or exists (
    select from public.gk_events
    where id = p_id and sender = me and recipient = peer and contact = p_contact
      and kind = 'text' and body = p_body
  ) then
    return p_id;
  end if;
  if not exists (select from public.gk_text_clients where user_id = peer) then
    raise exception 'Recipient needs a text-capable client';
  end if;
  raise exception 'Message ID conflict';
end
$$;

revoke all on function public.gk_enable_text(), public.gk_send_text(uuid,uuid,text) from public, anon;
grant execute on function public.gk_enable_text(), public.gk_send_text(uuid,uuid,text) to authenticated;
commit;
