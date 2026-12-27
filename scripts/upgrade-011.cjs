// Upgrade a dedicated 011 project. External services are explicitly opt-in.
'use strict';
const source=require('./source-sql.cjs')();
const start=source.indexOf('-- 012_enrollment.sql');
const end=source.indexOf('create function public.gk_network_version()');
if(start<0 || end<=start || !source.includes('-- 014_receipts.sql')) throw Error('Missing migration');
process.stdout.write(`-- Agent Inbox 011 to 014
begin;
set local lock_timeout = '5s';
do $$begin
  if to_regclass('gk_private.enrollment') is null or
     to_regclass('gk_private.enrollment_intent') is not null then
    raise exception 'Dedicated Agent Inbox 011 database required';
  end if;
end$$;
${source.slice(start,end)}
notify pgrst, 'reload schema';
commit;
select 'ready' as inbox_014;
`);
