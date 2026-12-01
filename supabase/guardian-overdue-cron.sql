-- Apply after guardian-overdue.sql. Configure the private endpoint and public anon JWT at deployment.
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
create or replace function schooltap_overdue_private.tick() returns integer
language plpgsql security invoker set search_path='' as $$
declare cfg schooltap_overdue_private.config%rowtype; wake record; queued integer:=0;
begin
  select * into cfg from schooltap_overdue_private.config where singleton;
  if not found then return 0; end if;
  for wake in select * from schooltap_overdue_private.reserve() loop
    perform net.http_post(url:=cfg.endpoint,headers:=jsonb_build_object(
      'Content-Type','application/json','Authorization','Bearer '||cfg.anon_jwt,
      'X-SchoolTap-Reminder',wake.event_id::text||'.'||wake.proof),
      body:='{}'::jsonb,timeout_milliseconds:=30000);
    queued:=queued+1;
  end loop;
  return queued;
end $$;
revoke all on function schooltap_overdue_private.tick() from public,anon,authenticated,service_role;
select cron.schedule('schooltap-native-missed-exit','* * * * *','select schooltap_overdue_private.tick()');
