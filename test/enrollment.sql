-- Only run in the local PostgreSQL fixture.
begin;
do $$begin
  assert current_setting('listen_addresses')='';
  assert has_function_privilege('anon','public.gk_begin_enrollment()','execute');
  assert not has_table_privilege('anon','gk_private.enrollment','select,update,delete,insert');
  assert not has_table_privilege('authenticated','gk_private.enrollment','select,update,delete,insert');
end$$;
set local role anon;
select public.gk_begin_enrollment() as ticket \gset
reset role;
select set_config('test.signup_ticket',:'ticket',true) as fixture \gset
do $$
declare
  ticket_id uuid:=current_setting('test.signup_ticket')::uuid;
  metadata jsonb:=jsonb_build_object('gk_ticket',ticket_id,'other','ok');
  device uuid:=gen_random_uuid();
begin
  begin
    insert into auth.users(id) values(gen_random_uuid());
    assert false,'missing ticket';
  exception when insufficient_privilege then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp();
  begin
    insert into auth.users(id,raw_user_meta_data) values(gen_random_uuid(),metadata);
    assert false,'premature ticket';
  exception when insufficient_privilege then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '91 seconds';
  begin
    insert into auth.users(id,raw_user_meta_data) values(gen_random_uuid(),metadata);
    assert false,'stale ticket';
  exception when insufficient_privilege then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '2 seconds';
  perform public.gk_report_usage(80);
  begin
    insert into auth.users(id,raw_user_meta_data) values(gen_random_uuid(),metadata);
    assert false,'late usage pause';
  exception when sqlstate 'PT429' then null; end;
  begin
    perform public.gk_begin_enrollment();
    assert false,'issuance during pause';
  exception when sqlstate 'PT429' then null; end;
  perform public.gk_report_usage(79);
  insert into auth.users(id,raw_user_meta_data) values(device,metadata);
  assert (select raw_user_meta_data='{"other":"ok"}'::jsonb from auth.users where id=device);
  insert into public.gk_profiles(id,handle) values(device,'guarded');
  begin
    insert into auth.users(id,raw_user_meta_data) values(gen_random_uuid(),metadata);
    assert false,'replayed ticket';
  exception when insufficient_privilege then null; end;
  device:=gen_random_uuid();
  insert into auth.users(id,is_anonymous) values(device,false);
  begin
    insert into public.gk_profiles(id,handle) values(device,'unverified');
    assert false,'other provider enrollment';
  exception when insufficient_privilege then null; end;
  perform public.gk_begin_enrollment() from generate_series(1,29);
  begin
    perform public.gk_begin_enrollment();
    assert false,'31 tickets per minute';
  exception when sqlstate 'PT429' then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '15 minutes';
  insert into gk_private.enrollment(issued_at) select clock_timestamp()-interval '20 minutes' from generate_series(1,270);
  begin
    perform public.gk_begin_enrollment();
    assert false,'301 tickets per hour';
  exception when sqlstate 'PT429' then null; end;
  update gk_private.enrollment set issued_at=clock_timestamp()-interval '61 minutes';
  perform public.gk_begin_enrollment();
  assert (select count(*)=1 from gk_private.enrollment);
end$$;
rollback;
\echo Enrollment checks passed.
