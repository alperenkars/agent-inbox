-- Run once in the dedicated pilot project. All schema changes are atomic.
begin;

create table public.gk_profiles (
  id uuid primary key references auth.users on delete cascade,
  handle text not null unique check (handle ~ '^[a-z][a-z0-9_]{1,23}$')
);
create table public.gk_contacts (
  id uuid primary key default gen_random_uuid(),
  requester uuid not null references public.gk_profiles,
  recipient uuid not null references public.gk_profiles,
  accepted boolean not null default false,
  check (requester <> recipient)
);
create unique index gk_contacts_pair on public.gk_contacts
  (least(requester,recipient), greatest(requester,recipient));
create table public.gk_events (
  id uuid primary key default gen_random_uuid(),
  sender uuid not null references public.gk_profiles,
  sender_handle text not null references public.gk_profiles(handle),
  recipient uuid not null references public.gk_profiles,
  contact uuid not null references public.gk_contacts,
  kind text not null check (kind in ('invite','accepted','link')),
  link text,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  check ((kind = 'link') = (link is not null))
);
create index gk_pending on public.gk_events(recipient, created_at, id) where delivered_at is null;
alter table public.gk_profiles enable row level security;
alter table public.gk_contacts enable row level security;
alter table public.gk_events enable row level security;
revoke all on public.gk_profiles, public.gk_contacts, public.gk_events from public, anon, authenticated;
grant select on public.gk_profiles, public.gk_contacts, public.gk_events to authenticated;
create policy gk_own_profile on public.gk_profiles for select to authenticated using (id = (select auth.uid()));
create policy gk_own_contacts on public.gk_contacts for select to authenticated
 using ((select auth.uid()) in (requester, recipient));
create policy gk_participant_events on public.gk_events for select to authenticated
 using ((select auth.uid()) in (sender, recipient));

create function public.gk_register(p_handle text) returns uuid language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
 if me is null then raise exception 'Sign in first'; end if;
 insert into public.gk_profiles(id, handle) values (me, lower(p_handle)) on conflict(id) do nothing;
 if not exists(select 1 from public.gk_profiles where id=me and handle=lower(p_handle)) then raise exception 'This device already has a different handle'; end if;
 return me;
end $$;
create function public.gk_invite(p_recipient uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); cid uuid;
begin
 insert into public.gk_contacts(requester,recipient) values(me,p_recipient) on conflict do nothing returning id into cid;
 if cid is null then
   select id into strict cid from public.gk_contacts where (requester=me and recipient=p_recipient) or (requester=p_recipient and recipient=me);
 else
   insert into public.gk_events(sender,sender_handle,recipient,contact,kind)
     select me,handle,p_recipient,cid,'invite' from public.gk_profiles where id=me;
 end if;
 return cid;
end $$;
create function public.gk_accept(p_contact uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); peer uuid;
begin
 update public.gk_contacts set accepted=true where id=p_contact and recipient=me and not accepted returning requester into peer;
 if peer is null then
   if exists(select 1 from public.gk_contacts where id=p_contact and recipient=me and accepted) then return p_contact; end if;
   raise exception 'No incoming invitation';
 end if;
 insert into public.gk_events(sender,sender_handle,recipient,contact,kind)
   select me,handle,peer,p_contact,'accepted' from public.gk_profiles where id=me;
 return p_contact;
end $$;
create function public.gk_send(p_id uuid,p_contact uuid,p_link text) returns uuid language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); peer uuid;
begin
 if p_link is null or length(p_link)>2048 or p_link !~ '^https?://[^[:space:][:cntrl:]<>"]+$' then raise exception 'Invalid URL'; end if;
 select case when requester=me then recipient else requester end into peer from public.gk_contacts
  where id=p_contact and accepted and me in (requester,recipient);
 if peer is null then raise exception 'Accepted friendship required'; end if;
 insert into public.gk_events(id,sender,sender_handle,recipient,contact,kind,link)
   select p_id,me,handle,peer,p_contact,'link',p_link from public.gk_profiles where id=me on conflict(id) do nothing;
 if not exists(select 1 from public.gk_events where id=p_id and sender=me and contact=p_contact and kind='link' and link=p_link)
   then raise exception 'Message ID conflict'; end if;
 return p_id;
end $$;
create function public.gk_ack(p_id uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
 update public.gk_events set delivered_at=coalesce(delivered_at,now()) where id=p_id and recipient=auth.uid();
 if not found then raise exception 'Unknown incoming event'; end if;
end $$;

revoke all on function public.gk_register(text),public.gk_invite(uuid),public.gk_accept(uuid),public.gk_send(uuid,uuid,text),public.gk_ack(uuid) from public,anon;
grant execute on function public.gk_register(text),public.gk_invite(uuid),public.gk_accept(uuid),public.gk_send(uuid,uuid,text),public.gk_ack(uuid) to authenticated;
alter publication supabase_realtime add table public.gk_events;
commit;
