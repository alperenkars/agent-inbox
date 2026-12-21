-- Apply once after 006. The owner and every paired device use separate
-- Supabase Auth sessions. Only the owner can pair or revoke other devices.
begin;
set local search_path = '';

-- One primary key covers both enrollment paths. A simultaneous registration
-- and link must contend for this key even if neither can see the other yet.
create table gk_private.device_profiles (
  device uuid primary key references auth.users(id) on delete cascade,
  profile uuid not null references public.gk_profiles(id) on delete cascade
);
create index gk_device_owner on gk_private.device_profiles(profile);
create table gk_private.device_codes (
  profile uuid primary key references public.gk_profiles(id) on delete cascade,
  code_hash bytea unique not null,
  expires_at timestamptz not null
);
alter table gk_private.device_profiles enable row level security;
alter table gk_private.device_codes enable row level security;
revoke all on gk_private.device_profiles, gk_private.device_codes from public, anon, authenticated;

create function gk_private.enroll_owner() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into gk_private.device_profiles(device, profile) values (new.id, new.id)
    on conflict (device) do nothing;
  if not found then raise exception 'Device already registered'; end if;
  return new;
end
$$;
revoke all on function gk_private.enroll_owner() from public, anon, authenticated;

create trigger gk_enroll_owner after insert on public.gk_profiles
  for each row execute function gk_private.enroll_owner();
insert into gk_private.device_profiles(device, profile) select id, id from public.gk_profiles;

-- Unregistered users retain their own UID so the existing invitation flow
-- can enroll them. No API parameter can choose which identity an RPC uses.
create function gk_private.actor() returns uuid
language sql stable security definer set search_path = '' as $$
  select coalesce((select profile from gk_private.device_profiles where device = auth.uid()), auth.uid())
$$;
revoke all on function gk_private.actor() from public, anon;
grant execute on function gk_private.actor() to authenticated;

-- Serialize issue, redeem and revoke on the same owner row. Only the newest
-- code is valid. Two random v4 UUIDs provide 244 random bits without pgcrypto.
create function public.gk_new_device_code() returns text
language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  perform from public.gk_profiles where id = owner_id for update;
  if not found then raise exception 'Profile owner required'; end if;
  insert into gk_private.device_codes(profile, code_hash, expires_at)
    values (owner_id, sha256(convert_to(token,'UTF8')), clock_timestamp() + interval '5 minutes')
    on conflict (profile) do update
      set code_hash = excluded.code_hash, expires_at = excluded.expires_at;
  return token;
end
$$;

create function public.gk_link_device(p_code text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  device_id uuid := auth.uid();
  digest bytea;
  owner_id uuid;
begin
  if device_id is null or p_code is null or p_code !~ '^[0-9a-f]{64}$'
     or exists (select from gk_private.device_profiles where device = device_id) then
    raise exception 'Device code unavailable';
  end if;
  digest := sha256(convert_to(p_code,'UTF8'));
  select profile into owner_id from gk_private.device_codes where code_hash = digest;
  if not found then raise exception 'Device code unavailable'; end if;

  perform from public.gk_profiles where id = owner_id for update;
  if not found then raise exception 'Device code unavailable'; end if;
  -- Check expiry and revocation again *after* waiting for concurrent writers.
  delete from gk_private.device_codes
    where profile = owner_id and code_hash = digest and expires_at > clock_timestamp();
  if not found then raise exception 'Device code unavailable'; end if;
  insert into gk_private.device_profiles(device, profile) values (device_id, owner_id)
    on conflict (device) do nothing;
  if not found then raise exception 'Device code unavailable'; end if;
  return owner_id;
end
$$;

create function public.gk_unlink_devices() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  removed integer;
begin
  perform from public.gk_profiles where id = owner_id for update;
  if not found then raise exception 'Profile owner required'; end if;
  delete from gk_private.device_codes where profile = owner_id;
  delete from gk_private.device_profiles where profile = owner_id and device <> owner_id;
  get diagnostics removed = row_count;
  return removed;
end
$$;
revoke all on function public.gk_new_device_code(), public.gk_link_device(text),
  public.gk_unlink_devices() from public, anon;
grant execute on function public.gk_new_device_code(), public.gk_link_device(text),
  public.gk_unlink_devices() to authenticated;

alter policy gk_own_profile on public.gk_profiles
  using (id = (select gk_private.actor()));
alter policy gk_own_contacts on public.gk_contacts
  using ((select gk_private.actor()) in (requester, recipient));
alter policy gk_participant_events on public.gk_events
  using ((select gk_private.actor()) in (sender, recipient));

-- Preserve the bodies and ACLs of 001-006 except for their identity lookup.
-- Use exact schema-qualified signatures, never catalog-wide substitution.
-- auth.uid(), gk_register and the device-management RPCs stay unchanged.
do $migration$
declare
  target regprocedure;
  definition text;
begin
  foreach target in array array[
    'public.gk_invite(uuid)'::regprocedure,
    'public.gk_accept(uuid)'::regprocedure,
    'public.gk_send(uuid,uuid,text)'::regprocedure,
    'public.gk_ack(uuid)'::regprocedure,
    'public.gk_make_invite()'::regprocedure,
    'public.gk_friends()'::regprocedure,
    'public.gk_enable_text()'::regprocedure,
    'public.gk_send_text(uuid,uuid,text)'::regprocedure,
    'gk_private.set_visibility(boolean)'::regprocedure,
    'gk_private.heartbeat()'::regprocedure,
    'gk_private.directory()'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    if position('auth.uid()' in definition) = 0 then
      raise exception 'Unexpected identity lookup in %', target;
    end if;
    execute replace(definition, 'auth.uid()', '(select gk_private.actor())');
  end loop;
end
$migration$;

-- A linked device can accept a friend's invite only as its existing profile.
-- Never attempt to register a second identity under its Auth UID.
create or replace function public.gk_claim_invite(p_token text,p_handle text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := gk_private.actor();
  l public.gk_invite_links;
  c public.gk_contacts;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into l from public.gk_invite_links
    where token_hash=sha256(convert_to(p_token,'UTF8')) for update;
  if l.used_by=me then return l.contact; end if;
  if not found or l.expires_at<=now() or l.used_by is not null or me=l.inviter then
    raise exception 'Invite unavailable';
  end if;
  if me = auth.uid() then
    perform public.gk_register(p_handle);
  elsif not exists (select from public.gk_profiles where id=me and handle=lower(p_handle)) then
    raise exception 'This device already has a different handle';
  end if;
  insert into public.gk_contacts(requester,recipient,accepted) values(l.inviter,me,true)
    on conflict do nothing returning * into c;
  if c.id is null then
    select * into strict c from public.gk_contacts where least(requester,recipient)=least(me,l.inviter)
      and greatest(requester,recipient)=greatest(me,l.inviter) for update;
    if not c.accepted then update public.gk_contacts set accepted=true where id=c.id; end if;
  end if;
  update public.gk_invite_links set used_by=me,contact=c.id where token_hash=l.token_hash;
  insert into public.gk_events(sender,sender_handle,recipient,contact,kind)
    select me,handle,l.inviter,c.id,'accepted' from public.gk_profiles where id=me;
  return c.id;
end
$$;
revoke execute on function public.gk_register(text) from authenticated, public, anon;
commit;
