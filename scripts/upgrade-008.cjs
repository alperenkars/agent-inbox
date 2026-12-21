// Additive upgrade for a dedicated 001–008 network. Never use an installer
// or service credentials to update a running project.
'use strict';
const source=require('./source-sql.cjs')();
const start=source.indexOf('-- 009_limits.sql');
const end=source.indexOf('create function public.gk_network_version()');
if(start<0 || end<=start || !source.includes('-- 011_enrollment.sql')) throw Error('Missing migration');
process.stdout.write(`-- Agent Inbox · 008 to 011
begin;
set local lock_timeout = '5s';
do $$begin
  if to_regprocedure('public.gk_signup(text)') is null or
     to_regclass('gk_private.device_profiles') is null or
     to_regclass('gk_private.limits') is not null then
    raise exception 'Dedicated Agent Inbox 008 database required';
  end if;
end$$;
${source.slice(start,end)}
notify pgrst, 'reload schema';
commit;
select 'ready' as inbox_protection, message_minute, message_day, contacts, max_connections
from gk_private.limits where singleton;
`);
