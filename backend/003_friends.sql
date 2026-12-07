begin;
create function public.gk_friends() returns table(contact uuid,handle text)
language sql stable security definer set search_path='' as $$
 select c.id,p.handle from public.gk_contacts c
 join public.gk_profiles p on p.id=case when c.requester=auth.uid() then c.recipient else c.requester end
 where c.accepted and auth.uid() in (c.requester,c.recipient)
$$;
revoke all on function public.gk_friends() from public,anon;
grant execute on function public.gk_friends() to authenticated;
commit;
