-- Optional. Apply once after 007 only on networks that allow joining
-- without an invitation. This limit covers this RPC, not invited profiles.
begin;
set local search_path = '';

-- Keep only timestamps, in a single private row shared by all signups.
create table gk_private.signup_window (
  singleton boolean primary key check (singleton),
  arrivals timestamptz[] not null
);
alter table gk_private.signup_window enable row level security;
revoke all on gk_private.signup_window from public, anon, authenticated;
insert into gk_private.signup_window values (true, '{}');

create function public.gk_signup(p_handle text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  recent timestamptz[];
  arrived timestamptz;
begin
  if me is null or gk_private.actor() is distinct from me then
    raise exception 'Primary device required' using errcode = '42501';
  end if;
  if p_handle is null or p_handle collate "C" !~ '^[a-z][a-z0-9_]{1,23}$' then
    raise exception 'Invalid handle' using errcode = '22023';
  end if;

  -- The 007 enrollment trigger also arbitrates a concurrent device link.
  -- Only a retry by this owner with the same handle is idempotent. A
  -- handle collision with another profile retains SQLSTATE 23505.
  insert into public.gk_profiles(id, handle) values (me, p_handle)
    on conflict (id) do nothing;
  if not found then
    if not exists (select from public.gk_profiles where id = me and handle = p_handle) then
      raise exception 'Profile already registered' using errcode = '42501';
    end if;
    return me;
  end if;

  -- Serialize the rolling window after a new insert. Refusing a signup
  -- rolls back both the profile and its device mapping in this transaction.
  select arrivals into strict recent from gk_private.signup_window
    where singleton for update;
  arrived := clock_timestamp();
  recent := array(select t from unnest(recent) t where t > arrived - interval '1 hour');
  if cardinality(recent) >= 50 then
    raise exception 'Signup limit reached' using errcode = 'PT429';
  end if;
  update gk_private.signup_window set arrivals = array_append(recent, arrived) where singleton;
  return me;
end
$$;

revoke all on function public.gk_signup(text) from public, anon;
grant execute on function public.gk_signup(text) to authenticated;
commit;
