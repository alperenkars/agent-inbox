-- Enrollment is by invitation. Provision the first profile in the dashboard
-- after the owner has registered their device using the identity command.
begin;
revoke execute on function public.gk_register(text) from authenticated, public, anon;
commit;
