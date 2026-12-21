-- Apply once after 007 (and optional 008). Protect the actual writes, so
-- legacy clients, paired devices and invitation paths use the same budgets.
begin;
set local search_path = '';

-- A network owner can change individual limits or set them to NULL.
-- No client may set counters or change the policy.
create table gk_private.limits (
  singleton boolean primary key check (singleton),
  message_minute integer default 20 check (message_minute > 0),
  message_day integer default 200 check (message_day > 0),
  contacts integer default 50 check (contacts > 0),
  invites_day integer default 20 check (invites_day > 0),
  devices integer default 10 check (devices > 0),
  codes_hour integer default 10 check (codes_hour > 0),
  events_month integer default 100000 check (events_month > 0),
  database_bytes bigint default 500000000 check (database_bytes > 0),
  max_connections integer not null default 3 check (max_connections > 0),
  connections integer default 200 check (connections > 0),
  reported_percent integer not null default 0 check (reported_percent >= 0)
);
-- Local monthly allowance counts actual stored events, not the provider's
-- billable Realtime deliveries, egress or Auth usage. Those require metering
-- outside this database. Keep only one counter, including pre-upgrade rows.
create table gk_private.event_usage (
  singleton boolean primary key check (singleton),
  month_utc date not null,
  events bigint not null check (events >= 0)
);
create table gk_private.code_window (
  profile uuid primary key references public.gk_profiles on delete cascade,
  issued timestamptz[] not null
);
alter table gk_private.limits enable row level security;
alter table gk_private.event_usage enable row level security;
alter table gk_private.code_window enable row level security;
revoke all on gk_private.limits, gk_private.event_usage, gk_private.code_window
  from public, anon, authenticated;
insert into gk_private.limits(singleton) values (true);
create index gk_sender_window on public.gk_events(sender, created_at desc);
create index gk_invite_window on public.gk_invite_links(inviter, expires_at desc);
insert into gk_private.event_usage(singleton, month_utc, events)
  select true, date_trunc('month', now() at time zone 'UTC')::date, count(*)
  from public.gk_events
  where created_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC';

-- A trusted usage monitor may report the highest percentage across extra
-- budgets. A value >= 80 also serves as an operator switch. No automatic
-- expiry: recovery requires a new measurement or an explicit owner reset.
create function public.gk_report_usage(p_percent integer) returns void
language sql security definer set search_path = '' as $$
  update gk_private.limits set reported_percent = p_percent where singleton
$$;
revoke all on function public.gk_report_usage(integer) from public, anon, authenticated;
do $$begin
  if exists (select from pg_roles where rolname = 'service_role') then
    grant execute on function public.gk_report_usage(integer) to service_role;
  end if;
end$$;

-- Replaced by the connection migration when leases are enabled.
create function gk_private.active_connections() returns bigint
language sql stable security definer set search_path = '' as $$ select 0::bigint $$;

create function gk_private.assert_signup_open() returns void
language plpgsql security definer set search_path = '' as $$
declare
  caps gk_private.limits;
  usage gk_private.event_usage;
begin
  select * into strict caps from gk_private.limits where singleton;
  select * into strict usage from gk_private.event_usage where singleton;
  if caps.reported_percent >= 80
     or (usage.month_utc = date_trunc('month', clock_timestamp() at time zone 'UTC')::date
         and usage.events * 5 >= 4::bigint * caps.events_month)
     or (caps.connections is not null and gk_private.active_connections() * 5 >= 4::bigint * caps.connections)
     or (caps.database_bytes is not null and pg_database_size(current_database()) >= caps.database_bytes * 0.8)
  then
    raise exception 'Signup paused' using errcode = 'PT429';
  end if;
end
$$;

create function gk_private.limit_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform gk_private.assert_signup_open();
  return new;
end
$$;

-- One lock order for both sides of an acceptance. A new pending request
-- cannot fill the target's accepted address book. Bound each pending queue
-- separately so a full inbound queue does not block outgoing friendships.
create function gk_private.limit_contacts() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  cap integer;
  peer uuid;
  used bigint;
begin
  select contacts into strict cap from gk_private.limits where singleton;
  if cap is null then return new; end if;
  perform from public.gk_profiles where id in (new.requester, new.recipient)
    order by id for no key update;
  foreach peer in array array[new.requester, new.recipient] loop
    select count(*) into used from public.gk_contacts
      where accepted and peer in (requester, recipient) and id <> new.id;
    if used >= cap then
      raise exception 'Contact limit reached' using errcode = 'PT429';
    end if;
  end loop;
  if not new.accepted and (
      (select count(*) from public.gk_contacts where not accepted and requester = new.requester) > cap
      or (select count(*) from public.gk_contacts where not accepted and recipient = new.recipient) > cap
  ) then
    raise exception 'Contact limit reached' using errcode = 'PT429';
  end if;
  return new;
end
$$;

-- A link is issued with a 24h lifetime. Used links count too. The lock
-- shared with event insertion keeps direct requests and links on one budget.
create function gk_private.check_invites(owner_id uuid, cap integer, at_time timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if cap is not null and (
    (select count(*) from public.gk_invite_links where inviter = owner_id and expires_at > at_time)
    + (select count(*) from public.gk_events where sender = owner_id and kind = 'invite'
        and created_at > at_time - interval '24 hours')
  ) > cap then
    raise exception 'Invite limit reached' using errcode = 'PT429';
  end if;
end
$$;

create function gk_private.limit_invite() returns trigger
language plpgsql security definer set search_path = '' as $$
declare caps gk_private.limits;
begin
  perform from gk_private.event_usage where singleton for update;
  select * into strict caps from gk_private.limits where singleton;
  if (select count(*) from public.gk_contacts where accepted and new.inviter in (requester, recipient))
      >= caps.contacts then
    raise exception 'Contact limit reached' using errcode = 'PT429';
  end if;
  perform gk_private.check_invites(new.inviter, caps.invites_day, clock_timestamp());
  return new;
end
$$;

-- AFTER INSERT fires only for a newly stored event. An exact retry at the
-- limit still succeeds, while a conflict keeps the original RPC error.
-- Serialized accounting is intentional on this small shared network.
create function gk_private.limit_event() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  caps gk_private.limits;
  usage gk_private.event_usage;
  at_time timestamptz;
  period date;
  last_minute bigint;
  last_day bigint;
begin
  select * into strict usage from gk_private.event_usage where singleton for update;
  select * into strict caps from gk_private.limits where singleton;
  at_time := clock_timestamp();
  period := date_trunc('month', at_time at time zone 'UTC')::date;
  if usage.month_utc <> period then usage.events := 0; end if;
  if usage.events >= caps.events_month then
    raise exception 'Network limit reached' using errcode = 'PT429';
  end if;
  if new.kind in ('link', 'text') then
    select count(*) filter (where created_at > at_time - interval '1 minute'), count(*)
      into last_minute, last_day from public.gk_events
      where sender = new.sender and kind in ('link', 'text') and id <> new.id
        and created_at > at_time - interval '24 hours';
    if last_minute >= caps.message_minute then
      raise exception 'Minute message limit reached' using errcode = 'PT429';
    end if;
    if last_day >= caps.message_day then
      raise exception 'Daily message limit reached' using errcode = 'PT429';
    end if;
  elsif new.kind = 'invite' then
    perform gk_private.check_invites(new.sender, caps.invites_day, at_time);
  end if;
  update gk_private.event_usage set month_utc = period, events = usage.events + 1 where singleton;
  return new;
end
$$;

-- 007 locks the owner row for all code issue, redemption and unlink calls.
-- Deleting a redeemed code does not reset the issuance window.
create function gk_private.limit_code() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  cap integer;
  at_time timestamptz := clock_timestamp();
  recent timestamptz[];
begin
  select codes_hour into strict cap from gk_private.limits where singleton;
  if cap is null then return new; end if;
  recent := array(select t from gk_private.code_window w, unnest(w.issued) t
                   where w.profile = new.profile and t > at_time - interval '1 hour');
  if cardinality(recent) >= cap then
    raise exception 'Device code limit reached' using errcode = 'PT429';
  end if;
  insert into gk_private.code_window(profile,issued)
    values(new.profile, array_append(recent, at_time))
    on conflict (profile) do update set issued = excluded.issued;
  return new;
end
$$;

create function gk_private.limit_devices() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from gk_private.device_profiles where profile = new.profile)
     > (select devices from gk_private.limits where singleton) then
    raise exception 'Device limit reached' using errcode = 'PT429';
  end if;
  return new;
end
$$;

-- Retrying an acknowledgement must not emit another UPDATE to subscribers.
create or replace function public.gk_ack(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := gk_private.actor();
begin
  update public.gk_events set delivered_at = now()
    where id = p_id and recipient = me and delivered_at is null;
  if not found and not exists (select from public.gk_events where id = p_id and recipient = me)
    then raise exception 'Unknown incoming event'; end if;
end
$$;

revoke all on function gk_private.active_connections(), gk_private.assert_signup_open(),
  gk_private.limit_signup(), gk_private.limit_contacts(), gk_private.limit_invite(),
  gk_private.check_invites(uuid,integer,timestamptz), gk_private.limit_event(),
  gk_private.limit_code(), gk_private.limit_devices() from public, anon, authenticated;

create trigger gk_limit_signup after insert on public.gk_profiles
  for each row execute function gk_private.limit_signup();
create trigger gk_limit_contacts after insert or update of accepted on public.gk_contacts
  for each row execute function gk_private.limit_contacts();
create trigger gk_limit_invite after insert on public.gk_invite_links
  for each row execute function gk_private.limit_invite();
create trigger gk_limit_event after insert on public.gk_events
  for each row execute function gk_private.limit_event();
create trigger gk_limit_code before insert on gk_private.device_codes
  for each row execute function gk_private.limit_code();
create trigger gk_limit_devices after insert on gk_private.device_profiles
  for each row when (new.device <> new.profile) execute function gk_private.limit_devices();
commit;
