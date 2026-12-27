-- Receiving a message does not authorize or imply a model turn. For rows
-- acknowledged before this migration, use delivered_at as the receipt fallback.
begin;
set local search_path = '';

alter table public.gk_events add column received_at timestamptz;
create index gk_unreceived on public.gk_events(recipient, created_at, id)
  where received_at is null and delivered_at is null;
create index gk_for_model on public.gk_events(recipient, contact, created_at, id)
  where received_at is not null and delivered_at is null and kind in ('text','link');

-- Never put the recipient's opt-in on a row visible to the sender.
create table gk_private.auto_contacts (
  profile uuid not null references public.gk_profiles(id) on delete cascade,
  contact uuid not null references public.gk_contacts(id) on delete cascade,
  enabled_at timestamptz not null default clock_timestamp(),
  primary key (profile,contact)
);
alter table gk_private.auto_contacts enable row level security;
revoke all on gk_private.auto_contacts from public,anon,authenticated;

create function public.gk_set_auto(p_contact uuid,p_enabled boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare me uuid:=gk_private.actor();
begin
  if p_enabled is null then
    raise exception 'Explicit selection required' using errcode='22023';
  end if;
  perform from public.gk_contacts
    where id=p_contact and accepted and me in (requester,recipient) for update;
  if not found then raise exception 'Accepted friendship required' using errcode='42501'; end if;
  if p_enabled then
    insert into gk_private.auto_contacts(profile,contact) values(me,p_contact)
      on conflict(profile,contact) do nothing;
  else
    delete from gk_private.auto_contacts where profile=me and contact=p_contact;
  end if;
  return p_enabled;
end$$;

create function public.gk_auto_contacts() returns setof uuid
language sql stable security definer set search_path='' as $$
  select a.contact from gk_private.auto_contacts a join public.gk_contacts c on c.id=a.contact
  where a.profile=(select gk_private.actor()) and c.accepted
    and a.profile in (c.requester,c.recipient)
  order by a.contact
$$;

-- Mark one bounded, recipient-owned batch. Lock in UUID order if two linked
-- devices report overlapping pages. Retries and foreign IDs make no changes.
create function public.gk_receive(p_ids uuid[]) returns integer
language plpgsql security definer set search_path='' as $$
declare
  me uuid:=gk_private.actor();
  total integer;
begin
  if p_ids is null or cardinality(p_ids)>100 or array_ndims(p_ids)>1 then
    raise exception 'Expected up to 100 event ids' using errcode='22023';
  end if;
  with incoming as (
    select id from public.gk_events
    where id=any(p_ids) and recipient=me and received_at is null and delivered_at is null
    order by id for update
  )
  update public.gk_events e set received_at=clock_timestamp()
    from incoming i where e.id=i.id;
  get diagnostics total=row_count;
  return total;
end$$;

-- Existing callers can acknowledge a model turn directly. Keep the first
-- device time intact, and write both timestamps in one UPDATE if needed.
create or replace function public.gk_ack(p_id uuid) returns void
language plpgsql security definer set search_path='' as $$
declare
  me uuid:=gk_private.actor();
  stamp timestamptz:=clock_timestamp();
begin
  update public.gk_events set received_at=coalesce(received_at,stamp),
    delivered_at=greatest(received_at,stamp)
    where id=p_id and recipient=me and delivered_at is null;
  if not found and not exists(select from public.gk_events where id=p_id and recipient=me)
    then raise exception 'Unknown incoming event'; end if;
end$$;

-- A new grant never releases old messages. Recheck the same scope immediately
-- before starting a queued turn, including after a listener restart.
create function gk_private.model_candidates(p_limit integer,p_id uuid) returns setof public.gk_events
language sql stable security definer set search_path='' as $$
  select e.* from public.gk_events e
    join gk_private.auto_contacts a on a.profile=e.recipient and a.contact=e.contact
    join public.gk_contacts c on c.id=e.contact and c.accepted
  where e.recipient=(select gk_private.actor()) and e.created_at>a.enabled_at
    and e.recipient in (c.requester,c.recipient) and e.sender in (c.requester,c.recipient)
    and e.kind in ('text','link') and e.received_at is not null and e.delivered_at is null
    and (p_id is null or e.id=p_id)
  order by e.created_at,e.id limit least(100,greatest(0,coalesce(p_limit,25)))
$$;
create function public.gk_model_pending(p_limit integer default 25) returns setof public.gk_events
language sql stable security definer set search_path='' as $$
  select * from gk_private.model_candidates(p_limit,null)
$$;
create function public.gk_model_allowed(p_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select p_id is not null and exists(select from gk_private.model_candidates(1,p_id))
$$;

revoke all on function gk_private.model_candidates(integer,uuid),public.gk_receive(uuid[]),
  public.gk_set_auto(uuid,boolean),public.gk_auto_contacts(),public.gk_model_pending(integer),
  public.gk_model_allowed(uuid),public.gk_ack(uuid) from public,anon,authenticated;
grant execute on function public.gk_receive(uuid[]),public.gk_set_auto(uuid,boolean),
  public.gk_auto_contacts(),public.gk_model_pending(integer),public.gk_model_allowed(uuid),
  public.gk_ack(uuid) to authenticated;

-- One notification per affected profile per UPDATE, including a whole
-- receipt batch. The relay accepts at most two opaque rooms per wake ticket.
create or replace function gk_private.wake() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  profiles uuid[];
  target text;
  recipients uuid[];
  token text;
begin
  if tg_op='INSERT' then
    profiles:=array[new.sender,new.recipient];
  else
    select array_agg(distinct p.id) into profiles
      from old_receipts o join new_receipts n using(id)
      cross join lateral (values(n.sender),(n.recipient)) p(id)
      where n.received_at is distinct from o.received_at
         or n.delivered_at is distinct from o.delivered_at;
    if profiles is null then return null; end if;
  end if;
  select endpoint into target from gk_private.relay;
  if target is null then
    perform from gk_private.rooms where profile=any(profiles) order by profile for update;
    update gk_private.rooms set revision=revision+1 where profile=any(profiles);
    return null;
  end if;
  select array_agg(room) into recipients from gk_private.rooms r
  where profile=any(profiles) and exists (
    select from gk_private.connections c where c.profile=r.profile and c.expires_at>clock_timestamp());
  if recipients is null then return null; end if;
  delete from gk_private.wake_pass where expires_at<statement_timestamp();
  for i in 1..cardinality(recipients) by 2 loop
    token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
    insert into gk_private.wake_pass values(sha256(convert_to(token,'UTF8')),recipients[i:i+1],
      clock_timestamp()+interval '30 seconds');
    perform net.http_post(url:=target||'/wake',body:='{}'::jsonb,
      headers:=jsonb_build_object('Authorization','Bearer '||token),timeout_milliseconds:=5000);
  end loop;
  return null;
exception when others then
  raise warning 'Agent Inbox wake unavailable (%)',sqlstate;
  return null;
end$$;
revoke all on function gk_private.wake() from public,anon,authenticated;
create or replace trigger gk_notify_inbox after insert on public.gk_events
  for each row execute function gk_private.wake();
create trigger gk_notify_receipts after update on public.gk_events
  referencing old table as old_receipts new table as new_receipts
  for each statement execute function gk_private.wake();
notify pgrst, 'reload schema';
commit;
