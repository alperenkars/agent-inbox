-- Apply after 005. Only a receiver that opts in shares a short-lived signal.
begin;
create schema if not exists gk_private;
revoke all on schema gk_private from public, anon;
grant usage on schema gk_private to authenticated;
create table gk_private.presence (
  profile uuid primary key references public.gk_profiles on delete cascade,
  active_until timestamptz
);
alter table gk_private.presence enable row level security;
revoke all on gk_private.presence from public, anon, authenticated;

create function gk_private.set_visibility(enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if me is null or enabled is null then raise exception 'Invalid visibility request'; end if;
  if enabled then
    insert into gk_private.presence(profile) values (me) on conflict do nothing;
  else
    delete from gk_private.presence where profile = me;
  end if;
end
$$;
create function public.gk_visibility(p_enabled boolean) returns void
language sql security invoker set search_path = '' as $$
  select gk_private.set_visibility(p_enabled)
$$;

-- An in-flight heartbeat can never opt a user back in after they turn sharing off.
create function gk_private.heartbeat() returns void
language sql security definer set search_path = '' as $$
  update gk_private.presence set active_until = now() + interval '90 seconds'
  where profile = auth.uid()
$$;
create function public.gk_heartbeat() returns void
language sql security invoker set search_path = '' as $$
  select gk_private.heartbeat()
$$;

create index gk_contact_requester on public.gk_contacts(requester);
create index gk_contact_recipient on public.gk_contacts(recipient);
create index gk_last_sent on public.gk_events(sender, contact, created_at desc, id desc)
  where kind in ('link', 'text');

create function gk_private.directory()
returns table (contact uuid, handle text, relationship text, presence text,
               supports_text boolean, last_sent text)
language sql stable security definer set search_path = '' as $$
  select c.id, p.handle,
    case when c.accepted then 'accepted'
         when c.requester = auth.uid() then 'outgoing' else 'incoming' end,
    case when s.profile is null then 'unknown'
         when s.active_until > now() then 'connected' else 'inactive' end,
    t.user_id is not null,
    case when recent.id is null then null
         when recent.delivered_at is null then 'stored' else 'acknowledged' end
  from public.gk_contacts c
  join public.gk_profiles p on p.id = case when c.requester = auth.uid() then c.recipient else c.requester end
  left join gk_private.presence s on c.accepted and s.profile = p.id
  left join public.gk_text_clients t on c.accepted and t.user_id = p.id
  left join lateral (
    select e.id, e.delivered_at from public.gk_events e
    where c.accepted and e.contact = c.id and e.sender = auth.uid() and e.kind in ('link', 'text')
    order by e.created_at desc, e.id desc limit 1
  ) recent on true
  where auth.uid() in (c.requester, c.recipient)
  order by p.handle
$$;

create function public.gk_directory()
returns table (contact uuid, handle text, relationship text, presence text,
               supports_text boolean, last_sent text)
language sql stable security invoker set search_path = '' as $$
  select * from gk_private.directory()
$$;

revoke all on function gk_private.set_visibility(boolean), gk_private.heartbeat(), gk_private.directory(),
  public.gk_visibility(boolean), public.gk_heartbeat(), public.gk_directory() from public, anon;
grant execute on function gk_private.set_visibility(boolean), gk_private.heartbeat(), gk_private.directory(),
  public.gk_visibility(boolean), public.gk_heartbeat(), public.gk_directory() to authenticated;
commit;
