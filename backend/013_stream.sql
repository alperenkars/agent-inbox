-- Optional notification transport. No outbound requests on self-hosted installs.
begin;
set local search_path = '';

create table gk_private.relay (
  singleton boolean primary key default true check(singleton),
  endpoint text check(endpoint collate "C" ~ '^https://[a-z0-9-]+[.][a-z0-9-]+[.]workers[.]dev$')
);
insert into gk_private.relay values(true,null);
create table gk_private.rooms (
  profile uuid primary key references public.gk_profiles(id) on delete cascade,
  room uuid not null unique default gen_random_uuid(),
  revision bigint not null default 0
);
create table gk_private.stream_pass (
  digest bytea primary key,
  profile uuid not null,
  listener uuid not null,
  expires_at timestamptz not null,
  unique(profile,listener),
  foreign key(profile,listener) references gk_private.connections(profile,listener) on delete cascade
);
create table gk_private.wake_pass (
  digest bytea primary key,
  rooms uuid[] not null,
  expires_at timestamptz not null
);
create index gk_wake_expiry on gk_private.wake_pass(expires_at);
alter table gk_private.relay enable row level security;
alter table gk_private.rooms enable row level security;
alter table gk_private.stream_pass enable row level security;
alter table gk_private.wake_pass enable row level security;
revoke all on gk_private.relay,gk_private.rooms,gk_private.stream_pass,gk_private.wake_pass
  from public,anon,authenticated;

-- Issue at most one outstanding short-lived capability per active listener.
create function public.gk_stream_ticket(p_id uuid) returns text
language plpgsql security definer set search_path='' as $$
declare
  me uuid:=gk_private.actor();
  token text;
begin
  perform from gk_private.connections where profile=me and listener=p_id and device=auth.uid()
    and session_id=gk_private.current_session_id() and expires_at>clock_timestamp() for update;
  if not found then
    raise exception 'Active relay lease required' using errcode='42501';
  end if;
  insert into gk_private.rooms(profile) values(me) on conflict(profile) do nothing;
  if not exists(select from gk_private.relay where endpoint is not null) then return 'poll'; end if;
  token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
  insert into gk_private.stream_pass values(sha256(convert_to(token,'UTF8')),me,p_id,clock_timestamp()+interval '30 seconds')
    on conflict(profile,listener) do update set digest=excluded.digest,expires_at=excluded.expires_at;
  return token;
end$$;

-- Small change cursor for networks with no external notification service.
create function public.gk_stream_revision(p_id uuid) returns bigint
language sql stable security definer set search_path='' as $$
  select r.revision from gk_private.rooms r join gk_private.connections c using(profile)
    where c.profile=gk_private.actor() and c.listener=p_id and c.device=auth.uid()
      and c.session_id=gk_private.current_session_id() and c.expires_at>statement_timestamp()
$$;
revoke all on function public.gk_stream_revision(uuid) from public,anon;
grant execute on function public.gk_stream_revision(uuid) to authenticated;

create function public.gk_redeem_stream(p_ticket text) returns jsonb
language sql security definer set search_path='' as $$
  delete from gk_private.stream_pass t using gk_private.rooms r,gk_private.connections c
  where octet_length(p_ticket)=64 and t.digest=sha256(convert_to(p_ticket,'UTF8'))
    and t.profile=r.profile and t.profile=c.profile and t.listener=c.listener
    and least(t.expires_at,c.expires_at)>clock_timestamp()
  returning jsonb_build_object('room',r.room,'listener',t.listener)
$$;
create function public.gk_redeem_wake(p_ticket text) returns jsonb
language sql security definer set search_path='' as $$
  delete from gk_private.wake_pass where octet_length(p_ticket)=64
    and digest=sha256(convert_to(p_ticket,'UTF8')) and expires_at>clock_timestamp()
  returning to_jsonb(rooms)
$$;

-- pg_net only dispatches after commit. Wake failures cannot roll back mail.
create function gk_private.wake() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  target text;
  recipients uuid[];
  token text;
begin
  if tg_op='UPDATE' and new.delivered_at is not distinct from old.delivered_at then return new; end if;
  select endpoint into target from gk_private.relay;
  if target is null then
    -- Lock both participants in stable order for simultaneous direct sends.
    perform from gk_private.rooms where profile in(new.sender,new.recipient) order by profile for update;
    update gk_private.rooms set revision=revision+1 where profile in(new.sender,new.recipient);
    return new;
  end if;
  select array_agg(room) into recipients from gk_private.rooms r
  where profile in(new.sender,new.recipient) and exists (
    select from gk_private.connections c where c.profile=r.profile and c.expires_at>clock_timestamp());
  if recipients is null then return new; end if;
  delete from gk_private.wake_pass where expires_at<statement_timestamp();
  token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
  insert into gk_private.wake_pass values(sha256(convert_to(token,'UTF8')),recipients,clock_timestamp()+interval '30 seconds');
  perform net.http_post(url:=target||'/wake',body:='{}'::jsonb,
    headers:=jsonb_build_object('Authorization','Bearer '||token),timeout_milliseconds:=5000);
  return new;
exception when others then
  raise warning 'Agent Inbox wake unavailable (%)',sqlstate;
  return new;
end$$;
revoke all on function gk_private.wake(),public.gk_stream_ticket(uuid),public.gk_redeem_stream(text),
  public.gk_redeem_wake(text) from public,anon,authenticated;
grant execute on function public.gk_stream_ticket(uuid) to authenticated;
grant execute on function public.gk_redeem_stream(text),public.gk_redeem_wake(text) to anon;
create trigger gk_notify_inbox after insert or update of delivered_at on public.gk_events
  for each row execute function gk_private.wake();
notify pgrst, 'reload schema';
commit;
