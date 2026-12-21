-- Dedicated Agent Inbox projects only. Anonymous Supabase Auth creates a
-- database row even before the public profile exists. Limit that step too.
begin;
set local search_path = '';
create table gk_private.enrollment (
  ticket uuid primary key default gen_random_uuid(),
  issued_at timestamptz not null default clock_timestamp(),
  redeemed boolean not null default false
);
alter table gk_private.enrollment enable row level security;
revoke all on gk_private.enrollment from public, anon, authenticated;

-- Bound the size of the ticket pool even if callers never finish enrollment.
-- Short, serial issuance also prevents simultaneous requests taking the last
-- slot. No browser fingerprints, raw addresses, profile IDs or invite secrets.
create function public.gk_begin_enrollment() returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  ticket_id uuid;
  stamp timestamptz;
begin
  perform pg_advisory_xact_lock(807335,11);
  stamp:=clock_timestamp();
  delete from gk_private.enrollment where issued_at <= stamp-interval '1 hour';
  if (select count(*) from gk_private.enrollment) >= 300 or
     (select count(*) from gk_private.enrollment where issued_at > stamp-interval '1 minute') >= 30 then
    raise exception 'Enrollment limit reached' using errcode='PT429';
  end if;
  perform gk_private.assert_signup_open();
  insert into gk_private.enrollment default values returning ticket into ticket_id;
  return ticket_id;
end
$$;
revoke all on function public.gk_begin_enrollment() from public, authenticated;
grant execute on function public.gk_begin_enrollment() to anon;

create function gk_private.check_enrollment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  token text:=new.raw_user_meta_data ->> 'gk_ticket';
  stamp timestamptz:=clock_timestamp();
begin
  if token is null or token !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Enrollment required' using errcode='42501';
  end if;
  update gk_private.enrollment set redeemed=true
    where ticket=token::uuid and not redeemed
      and issued_at between stamp-interval '90 seconds' and stamp-interval '750 milliseconds';
  if not found then raise exception 'Enrollment required' using errcode='42501'; end if;
  perform gk_private.assert_signup_open();
  new.raw_user_meta_data:=new.raw_user_meta_data-'gk_ticket';
  return new;
end
$$;
revoke all on function gk_private.check_enrollment() from public, anon, authenticated;
create trigger gk_check_enrollment before insert on auth.users
  for each row when (new.is_anonymous is true) execute function gk_private.check_enrollment();

-- Other Auth providers cannot be used as an alternate Agent Inbox login.
-- This checks the server-managed flag, never mutable user metadata.
create function gk_private.check_device_auth() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists(select from auth.users where id=new.device and is_anonymous is true) then
    raise exception 'Anonymous device required' using errcode='42501';
  end if;
  return new;
end
$$;
revoke all on function gk_private.check_device_auth() from public, anon, authenticated;
create trigger gk_check_device_auth before insert on gk_private.device_profiles
  for each row execute function gk_private.check_device_auth();
commit;
