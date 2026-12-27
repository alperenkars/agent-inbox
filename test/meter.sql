-- Disposable PostgreSQL only. No network calls or real credentials.
create role service_role;
create schema vault;
create table vault.decrypted_secrets(name text primary key, decrypted_secret text);
create schema cron;
create table cron.job(jobname text primary key, schedule text, command text);
create function cron.schedule(text,text,text) returns bigint language sql as $$
  insert into cron.job values ($1,$2,$3) on conflict (jobname) do update
    set schedule = $2, command = $3 returning 42::bigint
$$;

create schema extensions;
create type extensions.http_header as (field varchar, value varchar);
create type extensions.http_request as (method text, uri varchar, headers extensions.http_header[],
                                       content_type varchar, content varchar);
create type extensions.http_response as (status integer, content_type varchar,
                                        headers extensions.http_header[], content varchar);
create function extensions.http_set_curlopt(varchar,varchar) returns boolean language sql as $$select true$$;
create function extensions.http_reset_curlopt() returns boolean language sql as $$select true$$;
create function extensions.http(req extensions.http_request) returns extensions.http_response
language plpgsql as $$
declare
  scenario text := current_setting('test.scenario');
  ts timestamptz := date_trunc('milliseconds', statement_timestamp());
  start_ts timestamptz := ts - interval '2 days';
  finish timestamptz := date_trunc('hour',ts) + interval '1 hour';
  base text := 'https://api.supabase.com/v2/organizations/inbox-test/';
  meter text;
  variant text;
  qty bigint;
  entries jsonb := '[]';
  item jsonb;
begin
  assert req.method = 'GET' and starts_with(req.uri,base);
  assert req.headers = array[('Authorization','Bearer sbp_fc_test_token')::extensions.http_header];
  if scenario = 'forbidden' then return (403,null,null,'denied')::extensions.http_response; end if;
  if scenario = 'exception' then raise exception 'Header %', req.headers; end if;
  if req.uri = base || 'billing/subscription' then
    item := jsonb_build_object('type','billing_subscription','id','inbox-test',
      'attributes',jsonb_build_object('plan',jsonb_build_object('id',case when scenario = 'pro' then 'pro' else 'free' end),
        'billing_cycle',jsonb_build_object('start',start_ts, 'end',ts + interval '20 days')));
  else
    meter := substring(req.uri from '/usage/meters/([a-z_]+)');
    variant := substring(req.uri from '&variants=([a-z]+)');
    assert req.uri = base || 'usage/meters/' || meter ||
      '?start_at=' || to_char(start_ts,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ||
      '&end_at=' || to_char(ts,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ||
      coalesce('&variants=' || variant,'');
    if meter = 'function_invocations' and scenario = 'partial' then
      return (503,null,null,'unavailable')::extensions.http_response;
    end if;
    qty := case coalesce(variant,meter)
      when 'uncached' then 3000000000
      when 'cached' then case when scenario = 'low' then 3999999999 else 4000000000 end
      when 'realtime_messages' then 800000 when 'realtime_peak_connections' then 20
      when 'platform' then 0 when 'function_invocations' then 150000 end;
    if variant is not null and qty > 0 then
      entries := jsonb_build_array(jsonb_build_object('variant',
        case when scenario = 'wrong_variant' then 'unexpected' else variant end,'quantity',qty));
    end if;
    item := jsonb_build_object('type','organization_usage_meter','id',meter,'attributes',
      jsonb_build_object('start_at',date_trunc('hour',start_ts),'end_at',finish,
        'aggregation',case meter when 'monthly_active_users' then 'last'
          when 'realtime_peak_connections' then 'max' else 'sum' end,
        'summary',jsonb_build_object('quantity',qty,'variants',entries)));
  end if;
  return (200,'application/json',null,jsonb_build_object('data',item)::text)::extensions.http_response;
end $$;
\ir ../scripts/meter.sql

begin;
set test.scenario = 'low';
do $$
declare
  r text;
  saved jsonb;
begin
  foreach r in array array['anon','authenticated','service_role'] loop
    assert not has_table_privilege(r, 'gk_private.meter','select,insert,update,delete');
    assert not has_function_privilege(r, 'gk_private.refresh_meter()','execute');
    assert not has_function_privilege(r, 'gk_private.configure_meter(text)','execute');
  end loop;
  assert gk_private.refresh_meter() = 'unconfigured';
  begin
    perform gk_private.configure_meter('inbox-test/../other');
    assert false, 'Invalid slug accepted';
  exception when check_violation then null; end;
  perform gk_private.configure_meter('inbox-test');
  perform gk_private.configure_meter('inbox-test');
  assert (select count(*) = 1 from cron.job where jobname = 'agent-inbox-meter' and
    schedule = '17 * * * *' and command = 'select gk_private.refresh_meter()');
  assert gk_private.refresh_meter() = 'missing_token';
  insert into vault.decrypted_secrets values ('agent_inbox_meter',E'sbp_fc_not_valid\r\n');
  assert gk_private.refresh_meter() = 'invalid_token';
  update vault.decrypted_secrets set decrypted_secret = 'sbp_test_token';
  assert gk_private.refresh_meter() = 'invalid_token';
  update vault.decrypted_secrets set decrypted_secret = 'sbp_fc_test_token';
  grant select on vault.decrypted_secrets to public;
  assert gk_private.refresh_meter() = 'unsafe_access';
  revoke select on vault.decrypted_secrets from public;
  grant create on schema extensions to authenticated;
  assert gk_private.refresh_meter() = 'unsafe_access';
  revoke create on schema extensions from authenticated;
  perform public.gk_report_usage(0);
  assert gk_private.refresh_meter() = 'ok';
  select usage_percent into saved from gk_private.meter;
  assert saved = '{"egress.cached":79,"egress.uncached":60,"realtime_peak_connections":10,
    "realtime_messages":40,"monthly_active_users.platform":0,"function_invocations":30}'::jsonb;
  set test.scenario = 'pro';
  assert gk_private.refresh_meter() = 'invalid_subscription';
  set test.scenario = 'wrong_variant';
  assert gk_private.refresh_meter() = 'invalid_response';
  set test.scenario = 'forbidden';
  assert gk_private.refresh_meter() = 'access_denied';
  set test.scenario = 'exception';
  assert gk_private.refresh_meter() = 'http_error';
  set test.scenario = 'partial';
  assert gk_private.refresh_meter() = 'http_error';
  assert (select usage_percent = saved and status = 'http_error' and
      row_to_json(m)::text not like '%sbp_fc_test_token%' from gk_private.meter m);
  assert (select reported_percent = 0 from gk_private.limits);
  set test.scenario = 'threshold';
  assert gk_private.refresh_meter() = 'threshold';
  assert (select reported_percent = 80 from gk_private.limits);
  begin
    perform gk_private.assert_signup_open();
    assert false, 'Signup not paused';
  exception when sqlstate 'PT429' then null; end;
  perform public.gk_report_usage(99);
  assert gk_private.refresh_meter() = 'threshold';
  set test.scenario = 'low';
  assert gk_private.refresh_meter() = 'ok';
  assert (select reported_percent = 99 from gk_private.limits);
end $$;
rollback;
\echo Meter checks passed with mocked Vault, Cron and Management API.

select gk_private.configure_meter('inbox-test');
\ir ../scripts/meter-local.sql
\ir ../scripts/meter-local.sql
begin;
set test.scenario='forbidden';
do $$
declare
  r text;
begin
  foreach r in array array['anon','authenticated','service_role'] loop
    assert not has_table_privilege(r, 'gk_private.local_meter','select,insert,update,delete');
    assert not has_function_privilege(r, 'gk_private.refresh_meters()','execute');
  end loop;
  assert (select count(*)=1 from cron.job where jobname='agent-inbox-meter' and
    schedule='17 * * * *' and command='select gk_private.refresh_meters()');
  insert into vault.decrypted_secrets values ('agent_inbox_meter','sbp_fc_test_token');
  update gk_private.event_usage set month_utc=date_trunc('month',now() at time zone 'UTC')::date, events=80000;
  update gk_private.limits set events_month=100000, connections=200, reported_percent=0;
  assert gk_private.refresh_meters()='access_denied';
  assert (select events_pct=80 and connections_pct=trunc(100.0*gk_private.active_connections()/200,4)
    and database_pct>0 and signins_30d_pct is null from gk_private.local_meter);
  assert (select reported_percent=0 from gk_private.limits);
  assert (select last_success is null and status='access_denied' from gk_private.meter);
  begin
    perform gk_private.assert_signup_open();
    assert false, 'Local event limit not enforced';
  exception when sqlstate 'PT429' then null; end;
  alter table auth.users add column last_sign_in_at timestamptz;
  update auth.users set last_sign_in_at=now()-interval '31 days';
  update auth.users set last_sign_in_at=now() where id=(select id from auth.users limit 1);
  update gk_private.event_usage set month_utc=month_utc-1;
  update gk_private.limits set connections=null;
  set test.scenario='low';
  assert gk_private.refresh_meters()='ok';
  assert (select count(*)=1 from gk_private.local_meter);
  assert (select signins_30d_pct=0.002 and events_pct=0 and connections_pct is null from gk_private.local_meter);
  assert (select last_success is not null and status='ok' from gk_private.meter);
  perform gk_private.assert_signup_open();
end $$;
rollback;
\echo Local sample, unavailable billing API and recovery passed.
