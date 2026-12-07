-- Apply after pilot.sql in the same pilot database.
begin;
create table public.gk_invite_links (
  token_hash bytea primary key,
  inviter uuid not null references public.gk_profiles(id),
  expires_at timestamptz not null,
  used_by uuid references public.gk_profiles(id),
  contact uuid references public.gk_contacts(id)
);
alter table public.gk_invite_links enable row level security;
revoke all on public.gk_invite_links from public, anon, authenticated;

create function public.gk_make_invite() returns text
language plpgsql security definer set search_path = '' as $$
declare token text := replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
begin
  insert into public.gk_invite_links(token_hash,inviter,expires_at)
  values(sha256(convert_to(token,'UTF8')),auth.uid(),now()+interval '24 hours');
  return token;
end $$;

create function public.gk_preview_invite(p_token text) returns text
language sql stable security definer set search_path = '' as $$
  select p.handle from public.gk_invite_links l join public.gk_profiles p on p.id=l.inviter
   where l.token_hash=sha256(convert_to(p_token,'UTF8')) and length(p_token)=64
     and l.expires_at>now() and l.used_by is null
$$;

create function public.gk_claim_invite(p_token text,p_handle text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare me uuid:=auth.uid(); l public.gk_invite_links; c public.gk_contacts;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into l from public.gk_invite_links where token_hash=sha256(convert_to(p_token,'UTF8')) for update;
  if l.used_by=me then return l.contact; end if;
  if not found or l.expires_at<=now() or l.used_by is not null or me=l.inviter then
    raise exception 'Invite unavailable';
  end if;
  perform public.gk_register(p_handle);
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
end $$;
revoke all on function public.gk_make_invite(),public.gk_preview_invite(text),public.gk_claim_invite(text,text) from public,anon;
grant execute on function public.gk_preview_invite(text) to anon,authenticated;
grant execute on function public.gk_make_invite(),public.gk_claim_invite(text,text) to authenticated;
commit;
