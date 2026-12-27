-- Owner only. Apply after configure_meter. Keeps the latest local sample.
begin;
set local search_path='';
create table if not exists gk_private.local_meter (
  singleton boolean primary key check(singleton),
  sampled_at timestamptz not null,
  database_pct numeric, events_pct numeric, connections_pct numeric, signins_30d_pct numeric
);
alter table gk_private.local_meter enable row level security;
revoke all on gk_private.local_meter from public,anon,authenticated,service_role;
create or replace function gk_private.refresh_meters() returns text
language plpgsql security invoker set search_path='' set timezone='UTC' as $$
declare
  t timestamptz:=statement_timestamp();
  users_30d bigint;
begin
  if not pg_try_advisory_xact_lock(807335,14) then return 'busy'; end if;
  begin
    select count(*) into users_30d from auth.users where last_sign_in_at between t-interval '30 days' and t;
  exception when undefined_column or undefined_table or insufficient_privilege then users_30d:=null;
  end;
  insert into gk_private.local_meter
    select true,t,trunc(100.0*pg_database_size(current_database())/l.database_bytes,4),
      trunc(100.0*(case when u.month_utc=date_trunc('month',t)::date then u.events else 0 end)/l.events_month,4),
      trunc(100.0*gk_private.active_connections()/l.connections,4),trunc(100.0*users_30d/50000,4)
    from gk_private.limits l join gk_private.event_usage u using(singleton)
    on conflict(singleton) do update set sampled_at=t,database_pct=excluded.database_pct,
      events_pct=excluded.events_pct,connections_pct=excluded.connections_pct,signins_30d_pct=excluded.signins_30d_pct;
  return gk_private.refresh_meter();
end $$;
revoke all on function gk_private.refresh_meters() from public,anon,authenticated,service_role;
select cron.schedule('agent-inbox-meter','17 * * * *','select gk_private.refresh_meters()');
commit;
