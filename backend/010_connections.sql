-- Apply after 009. An Agent Inbox listener needs an active slot for its
-- authenticated device and session. Supabase itself controls raw sockets:
-- RLS gates change delivery, not opening idle sockets or replaying a JWT.
begin;
set local search_path = '';

create table gk_private.connections (
  profile uuid not null references public.gk_profiles(id) on delete cascade,
  device uuid not null references gk_private.device_profiles(device) on delete cascade,
  session_id uuid not null,
  listener uuid not null,
  expires_at timestamptz not null,
  primary key (profile, listener)
);
create index gk_connections_device on gk_private.connections(device, session_id);
alter table gk_private.connections enable row level security;
revoke all on gk_private.connections from public, anon, authenticated;

create or replace function gk_private.active_connections() returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from gk_private.connections where expires_at > statement_timestamp()
$$;
revoke all on function gk_private.active_connections() from public, anon, authenticated;

create function gk_private.current_session_id() returns uuid
language sql stable set search_path = '' as $$
  select (nullif(current_setting('request.jwt.claims',true),'')::jsonb ->> 'session_id')::uuid
$$;
revoke all on function gk_private.current_session_id() from public, anon, authenticated;

-- Same UUID for renewals and retries. Session identity comes only from the
-- signed JWT; clients cannot reserve or release a different device's slot.
create function public.gk_connection(p_id uuid, p_release boolean default false)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  me uuid := gk_private.actor();
  actor_device uuid := auth.uid();
  actor_session uuid := gk_private.current_session_id();
  stamp timestamptz;
  until_at timestamptz;
  per_profile integer;
  network_cap integer;
begin
  if p_id is null or p_release is null or actor_session is null or actor_device is null then
    raise exception 'Authenticated session required' using errcode='42501';
  end if;
  -- Claims by linked devices serialize on the same owner, including revocation.
  perform from public.gk_profiles where id=me for no key update;
  if not found or not exists (select from gk_private.device_profiles
                             where device=actor_device and profile=me) then
    raise exception 'Registered device required' using errcode='42501';
  end if;
  if p_release then
    delete from gk_private.connections where profile=me and device=actor_device
      and session_id=actor_session and listener=p_id;
    return found;
  end if;

  stamp := clock_timestamp();
  delete from gk_private.connections where profile=me and expires_at <= stamp;
  select expires_at into until_at from gk_private.connections
    where profile=me and listener=p_id and device=actor_device and session_id=actor_session;
  if found then
    if until_at <= stamp + interval '70 seconds' then
      update gk_private.connections set expires_at=stamp + interval '90 seconds'
        where profile=me and listener=p_id;
    end if;
    return true;
  end if;

  -- Only new leases contend for a network slot. Keep routine renewal local.
  select max_connections, connections into strict per_profile, network_cap
    from gk_private.limits where singleton for no key update;
  if (select count(*) from gk_private.connections where profile=me) >= per_profile
    or (network_cap is not null and gk_private.active_connections() >= network_cap) then
    return false;
  end if;
  insert into gk_private.connections(profile,device,session_id,listener,expires_at)
    values (me,actor_device,actor_session,p_id,stamp + interval '90 seconds')
    on conflict do nothing;
  return found;
end
$$;
revoke all on function public.gk_connection(uuid,boolean) from public, anon;
grant execute on function public.gk_connection(uuid,boolean) to authenticated;

-- Keep participant-only history and offline replay available over PostgREST.
-- Postgres Changes evaluates the same RLS policy with JWT claims but without
-- the PostgREST request.method transaction setting. Presence is independent.
create function gk_private.can_stream() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select from gk_private.connections
    where device=auth.uid() and session_id=gk_private.current_session_id()
      and profile=gk_private.actor() and expires_at > statement_timestamp()
  )
$$;
revoke all on function gk_private.can_stream() from public, anon;
grant execute on function gk_private.can_stream() to authenticated;

create policy gk_event_transport on public.gk_events as restrictive for select to authenticated
  using (current_setting('request.method',true) in ('GET','HEAD') or (select gk_private.can_stream()));
commit;
