-- Optional, owner-only. See USAGE.md before adding a token to Vault.
-- Dedicated Supabase project after 009. Never add a token to this script.
begin;
set local search_path = '';

do $$
begin
  if to_regtype('extensions.http_request') is null then
    create extension if not exists http with schema extensions;
  end if;
  if to_regnamespace('cron') is null then
    create extension if not exists pg_cron;
  end if;
  if to_regclass('vault.decrypted_secrets') is null then
    raise exception 'Enable Supabase Vault first';
  end if;
end $$;

create table if not exists gk_private.meter (
  singleton boolean primary key default true check (singleton),
  slug text not null check (slug collate "C" ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
  last_attempt timestamptz,
  last_success timestamptz,
  status text not null default 'pending',
  usage_percent jsonb
);
alter table gk_private.meter enable row level security;
revoke all on gk_private.meter from public, anon, authenticated, service_role;

-- Refuse to read credentials if an API client can read Vault or create
-- objects in a schema involved in this job. Recheck before every poll.
create or replace function gk_private.check_meter_access() returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if exists (
    select from pg_roles r where rolname in ('anon', 'authenticated') and (
      has_column_privilege(r.oid, 'vault.decrypted_secrets', 'decrypted_secret', 'select')
      or exists (select from pg_namespace n
        where n.nspname in ('gk_private','extensions','vault','cron')
          and has_schema_privilege(r.oid, n.oid, 'create'))
    )
  ) then
    raise exception 'Unsafe meter privileges';
  end if;
end $$;
revoke all on function gk_private.check_meter_access() from public, anon, authenticated, service_role;
select gk_private.check_meter_access();

create or replace function gk_private.configure_meter(org_slug text) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  perform gk_private.check_meter_access();
  insert into gk_private.meter(slug) values (org_slug)
    on conflict (singleton) do update
      set slug = excluded.slug, last_attempt = null, last_success = null,
          status = 'pending', usage_percent = null
      where gk_private.meter.slug <> excluded.slug;
  perform cron.schedule('agent-inbox-meter', '17 * * * *', 'select gk_private.refresh_meter()');
end $$;
revoke all on function gk_private.configure_meter(text) from public, anon, authenticated, service_role;

create or replace function gk_private.refresh_meter() returns text
language plpgsql security invoker set search_path = '' set timezone = 'UTC' as $$
declare
  org text;
  pat text;
  base_url text;
  request_url text;
  http_status integer;
  body text;
  item jsonb;
  attr jsonb;
  variants jsonb;
  quantity numeric;
  cycle_start timestamptz;
  measured_at timestamptz := date_trunc('milliseconds', statement_timestamp());
  end_hour timestamptz;
  metric record;
  percent integer;
  peak integer := 0;
  readings jsonb := '{}';
  result text := 'unsafe_access';
begin
  if not pg_try_advisory_xact_lock(807335, 14) then return 'busy'; end if;
  select slug into org from gk_private.meter where singleton for update;
  if not found then return 'unconfigured'; end if;

  -- This block rolls back the entire sample on missing or malformed data.
  -- Never persist a response, request, exception detail or request header.
  begin
    perform gk_private.check_meter_access();
    result := 'missing_token';
    select decrypted_secret into strict pat
      from vault.decrypted_secrets where name = 'agent_inbox_meter';
    -- Scoped PAT prefix is a sanity check. Verify the actual permissions
    -- at mint time. No local format check can prove the granted scopes.
    if pat is null or pat collate "C" !~ '^sbp_fc[a-zA-Z0-9_.-]{6,250}$' then
      result := 'invalid_token';
      raise exception 'Invalid token';
    end if;
    result := 'http_setup_error';
    perform extensions.http_reset_curlopt();
    perform extensions.http_set_curlopt('CURLOPT_SSL_VERIFYHOST', '2');
    perform extensions.http_set_curlopt('CURLOPT_SSL_VERIFYPEER', '1');
    perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '5000');
    base_url := 'https://api.supabase.com/v2/organizations/' || org;
    end_hour := date_trunc('hour', measured_at);
    if measured_at <> end_hour then end_hour := end_hour + interval '1 hour'; end if;

    -- Keep these six Free budgets in sync with scripts/report-usage.cjs.
    for metric in
      select * from (values
        (0, 'subscription', null, null, null),
        (1, 'egress', 'uncached', 'sum', 5000000000),
        (2, 'egress', 'cached', 'sum', 5000000000),
        (3, 'realtime_messages', null, 'sum', 2000000),
        (4, 'realtime_peak_connections', null, 'max', 200),
        (5, 'monthly_active_users', 'platform', 'last', 50000),
        (6, 'function_invocations', null, 'sum', 500000)
      ) as rows(seq, meter, variant, aggregation, quota) order by seq
    loop
      if metric.seq = 0 then
        request_url := base_url || '/billing/subscription';
      else
        request_url := base_url || '/usage/meters/' || metric.meter ||
          '?start_at=' || to_char(cycle_start, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ||
          '&end_at=' || to_char(measured_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ||
          coalesce('&variants=' || metric.variant, '');
      end if;

      result := 'http_error';
      select r.status, r.content into strict http_status, body
        from extensions.http(('GET', request_url,
          array[('Authorization','Bearer ' || pat)::extensions.http_header],
          null, null)::extensions.http_request) as r;
      if http_status is distinct from 200 then
        if http_status in (401,403) then result := 'access_denied'; end if;
        raise exception 'Usage request failed';
      end if;
      result := 'invalid_response';
      item := body::jsonb -> 'data';
      attr := item -> 'attributes';
      if metric.seq = 0 then
        result := 'invalid_subscription';
        cycle_start := (attr #>> '{billing_cycle,start}')::timestamptz;
        if (item ->> 'type' = 'billing_subscription' and item ->> 'id' = org
          and attr #>> '{plan,id}' = 'free'
          and cycle_start < measured_at and cycle_start >= measured_at - interval '60 days'
          and (attr #>> '{billing_cycle,end}')::timestamptz > measured_at) is not true
        then raise exception 'Invalid subscription'; end if;
        continue;
      end if;

      quantity := (attr #>> '{summary,quantity}')::numeric;
      variants := attr #> '{summary,variants}';
      if (item ->> 'type' = 'organization_usage_meter' and item ->> 'id' = metric.meter
        and attr ->> 'aggregation' = metric.aggregation
        and (attr ->> 'start_at')::timestamptz = date_trunc('hour', cycle_start)
        and (attr ->> 'end_at')::timestamptz = end_hour
        and jsonb_typeof(attr #> '{summary,quantity}') = 'number'
        and quantity >= 0 and quantity = trunc(quantity)
        and (metric.variant is null or (quantity = 0 and variants = '[]'::jsonb)
          or (jsonb_array_length(variants) = 1 and variants -> 0 ->> 'variant' = metric.variant
              and variants -> 0 -> 'quantity' = to_jsonb(quantity)))) is not true
      then raise exception 'Invalid reading'; end if;
      percent := floor(quantity * 100 / metric.quota);
      peak := greatest(peak, percent);
      readings := readings || jsonb_build_object(
        metric.meter || coalesce('.' || metric.variant, ''), percent);
    end loop;
    perform extensions.http_reset_curlopt();

    -- Only raise the stored watermark. Manual pauses survive a lower sample.
    result := 'write_error';
    if peak >= 80 then
      update gk_private.limits set reported_percent = greatest(reported_percent, peak)
        where singleton;
      if not found then raise exception 'Missing limits'; end if;
    end if;
    result := case when peak >= 80 then 'threshold' else 'ok' end;
    update gk_private.meter set last_attempt = measured_at, last_success = measured_at,
      status = result, usage_percent = readings where singleton;
  exception when others then
    update gk_private.meter set last_attempt = measured_at, status = result where singleton;
  end;
  return result;
end $$;
revoke all on function gk_private.refresh_meter() from public, anon, authenticated, service_role;
commit;
