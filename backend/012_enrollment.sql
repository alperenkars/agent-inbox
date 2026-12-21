-- Keep anonymous first use automatic, but bound requests by network source
-- and reserve capacity for people holding a live invite or pairing code.
begin;
set local search_path = '';

alter table gk_private.enrollment
  add column source_tag bytea,
  add column purpose text not null default 'signup'
    check (purpose in ('signup','invite','device')),
  add column proof bytea,
  add constraint gk_enrollment_proof check ((purpose='signup')=(proof is null));

create table gk_private.enrollment_salt (
  singleton boolean primary key check (singleton),
  salt uuid not null default gen_random_uuid()
);
insert into gk_private.enrollment_salt(singleton) values(true);

-- A verified ticket may lead only to its original operation. Store this
-- separately so archiving an expired ticket never turns a restricted Auth
-- session into permission to register an unrelated account.
create table gk_private.enrollment_intent (
  device uuid primary key references auth.users(id) on delete cascade deferrable initially deferred,
  purpose text not null check (purpose in ('invite','device')),
  proof bytea not null,
  expires_at timestamptz not null
);
alter table gk_private.enrollment_salt enable row level security;
alter table gk_private.enrollment_intent enable row level security;
revoke all on gk_private.enrollment_salt, gk_private.enrollment_intent from public, anon, authenticated;

-- Headers are advisory. Global limits and proof validation apply even if
-- a self-managed proxy omits or fails to sanitize forwarding headers.
-- Use the hosted gateway's client address, or the documented Data API
-- fallback. Never persist or return the address. Collapse IPv6 to /64.
create function gk_private.enrollment_source() returns text
language plpgsql stable set search_path='' as $$
declare
  headers jsonb:=nullif(current_setting('request.headers',true),'')::jsonb;
  value text:=btrim(coalesce(nullif(headers->>'cf-connecting-ip',''),
                       split_part(headers->>'x-forwarded-for',',',1),''));
  addr inet;
begin
  if length(value)>45 or value !~ '^[0-9a-fA-F.:]+$' then return null; end if;
  addr:=value::inet;
  if family(addr)=6 then addr:=network(set_masklen(addr,64)); end if;
  return host(addr);
exception when invalid_text_representation then return null;
end $$;

create function gk_private.proof_expiry(kind text, digest bytea) returns timestamptz
language sql stable set search_path='' as $$
  select case kind
    when 'invite' then (select expires_at from public.gk_invite_links
                        where token_hash=digest and used_by is null)
    when 'device' then (select expires_at from gk_private.device_codes where code_hash=digest)
  end
$$;

create function gk_private.issue_enrollment(kind text, digest bytea) returns uuid
language plpgsql security definer set search_path='' as $$
declare
  stamp timestamptz;
  midnight date;
  prefix bytea;
  tag bytea;
  prior_tag bytea;
  verified boolean:=kind<>'signup';
  ticket_id uuid;
  minute_count int;
  hour_count int;
  outstanding int;
begin
  if verified and coalesce(gk_private.proof_expiry(kind,digest) > clock_timestamp(),false) is false then
    raise exception 'Enrollment unavailable' using errcode='42501';
  end if;
  perform pg_advisory_xact_lock(807335,11);
  stamp:=clock_timestamp();
  delete from gk_private.enrollment where issued_at <= stamp-interval '1 hour';
  -- Keep 10/min and 180/hour available to verified onboarding. Both paths
  -- share the original hard ceiling of 30/min and 300/hour.
  if (select count(*) from gk_private.enrollment) >= 300 or
     (select count(*) from gk_private.enrollment where issued_at > stamp-interval '1 minute') >= 30 or
     (not verified and (
       (select count(*) from gk_private.enrollment where purpose='signup') >= 120 or
       (select count(*) from gk_private.enrollment where purpose='signup'
          and issued_at > stamp-interval '1 minute') >= 20)) then
    raise exception 'Enrollment limit reached' using errcode='PT429';
  end if;
  if verified and (
      exists(select from gk_private.enrollment where proof=digest and issued_at>stamp-interval '90 seconds')
      or (select count(*) from gk_private.enrollment where proof=digest)>=3) then
    raise exception 'Enrollment limit reached' using errcode='PT429';
  end if;
  -- Daily pseudonyms, with overlap across midnight for rolling windows.
  midnight:=(stamp at time zone 'UTC')::date;
  select uuid_send(salt) || convert_to(gk_private.enrollment_source(),'UTF8')
      into strict prefix from gk_private.enrollment_salt where singleton;
  tag:=sha256(prefix || date_send(midnight));
  prior_tag:=sha256(prefix || date_send(midnight-1));
  select count(*) filter(where issued_at>stamp-interval '1 minute'), count(*),
         count(*) filter(where issued_at>stamp-interval '90 seconds' and not redeemed)
    into minute_count,hour_count,outstanding from gk_private.enrollment
   where source_tag in (tag,prior_tag) and (purpose<>'signup')=verified;
  if (not verified and (minute_count>=6 or hour_count>=12 or outstanding>=3)) or
     (verified and (minute_count>=12 or hour_count>=30)) then
    raise exception 'Enrollment limit reached' using errcode='PT429';
  end if;
  perform gk_private.assert_signup_open();
  insert into gk_private.enrollment(source_tag,purpose,proof) values(tag,kind,digest)
    returning ticket into ticket_id;
  return ticket_id;
end $$;

create or replace function public.gk_begin_enrollment() returns uuid
language sql security definer set search_path='' as $$
  select gk_private.issue_enrollment('signup',null)
$$;
create function public.gk_begin_verified_enrollment(p_kind text,p_digest text) returns uuid
language plpgsql security definer set search_path='' as $$
begin
  if p_kind is null or p_kind not in ('invite','device')
      or p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'Enrollment unavailable' using errcode='42501';
  end if;
  return gk_private.issue_enrollment(p_kind,decode(p_digest,'hex'));
end $$;

create or replace function gk_private.check_enrollment() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  token text:=new.raw_user_meta_data ->> 'gk_ticket';
  stamp timestamptz:=clock_timestamp();
  issued gk_private.enrollment;
  expiry timestamptz;
begin
  if token is null or token !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Enrollment required' using errcode='42501';
  end if;
  update gk_private.enrollment set redeemed=true
    where ticket=token::uuid and not redeemed
      and issued_at between stamp-interval '90 seconds' and stamp-interval '750 milliseconds'
    returning * into issued;
  if not found then raise exception 'Enrollment required' using errcode='42501'; end if;
  perform gk_private.assert_signup_open();
  if issued.purpose<>'signup' then
    expiry:=gk_private.proof_expiry(issued.purpose,issued.proof);
    if expiry is null or expiry<=clock_timestamp() then
      raise exception 'Enrollment unavailable' using errcode='42501';
    end if;
    insert into gk_private.enrollment_intent(device,purpose,proof,expires_at)
      values(new.id,issued.purpose,issued.proof,expiry);
  end if;
  new.raw_user_meta_data:=new.raw_user_meta_data-'gk_ticket';
  return new;
end $$;

-- Consumption and the underlying redemption are in the same transaction.
-- A conflicting handle or a failed redemption rolls back the intent too.
create function gk_private.redeem_intent(kind text, credential text) returns void
language plpgsql set search_path='' as $$
declare
  grant_row gk_private.enrollment_intent;
begin
  select * into grant_row from gk_private.enrollment_intent where device=auth.uid() for update;
  if not found then return; end if; -- existing accounts and the ordinary lane
  if kind<>grant_row.purpose or credential is null or credential !~ '^[0-9a-f]{64}$'
     or sha256(convert_to(credential,'UTF8'))<>grant_row.proof
     or grant_row.expires_at<=clock_timestamp()
     or gk_private.proof_expiry(kind,grant_row.proof) is distinct from grant_row.expires_at then
    raise exception 'Enrollment changed' using errcode='PT409';
  end if;
  delete from gk_private.enrollment_intent where device=grant_row.device;
end $$;

create or replace function gk_private.check_device_auth() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if not exists(select from auth.users where id=new.device and is_anonymous is true) then
    raise exception 'Anonymous device required' using errcode='42501';
  end if;
  if exists(select from gk_private.enrollment_intent where device=new.device) then
    raise exception 'Enrollment changed' using errcode='PT409';
  end if;
  return new;
end $$;

-- Keep the original, tested RPC implementations and their locks; revoke
-- direct client access after moving them behind the intent checks.
alter function public.gk_claim_invite(text,text) set schema gk_private;
alter function public.gk_link_device(text) set schema gk_private;
create function public.gk_claim_invite(p_token text,p_handle text) returns uuid
language plpgsql security definer set search_path='' as $$
begin
  perform gk_private.redeem_intent('invite',p_token);
  return gk_private.gk_claim_invite(p_token,p_handle);
end $$;
create function public.gk_link_device(p_code text) returns uuid
language plpgsql security definer set search_path='' as $$
begin
  perform gk_private.redeem_intent('device',p_code);
  return gk_private.gk_link_device(p_code);
end $$;

revoke all on function gk_private.issue_enrollment(text,bytea), gk_private.proof_expiry(text,bytea),
  gk_private.enrollment_source(), gk_private.redeem_intent(text,text),
  gk_private.gk_claim_invite(text,text), gk_private.gk_link_device(text)
  from public, anon, authenticated;
revoke all on function public.gk_begin_enrollment(), public.gk_begin_verified_enrollment(text,text)
  from public, authenticated;
grant execute on function public.gk_begin_enrollment(), public.gk_begin_verified_enrollment(text,text) to anon;
revoke all on function public.gk_claim_invite(text,text), public.gk_link_device(text) from public, anon;
grant execute on function public.gk_claim_invite(text,text), public.gk_link_device(text) to authenticated;
notify pgrst, 'reload schema';
commit;
