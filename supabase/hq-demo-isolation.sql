-- The public sales demo runs locally. Native apps reach the database through
-- scoped server endpoints; a project key or ordinary Auth account grants no roster access.
alter table public.schooltap_schools enable row level security;
alter table public.schooltap_students enable row level security;
alter table public.schooltap_ride_logs enable row level security;
alter table public.schooltap_logs enable row level security;
alter table public.schooltap_push_subscriptions enable row level security;

revoke all privileges on table
  public.schooltap_schools,
  public.schooltap_students,
  public.schooltap_ride_logs,
  public.schooltap_logs,
  public.schooltap_push_subscriptions
from public, anon, authenticated;

drop policy if exists pilot_all_schools on public.schooltap_schools;
drop policy if exists pilot_all_students on public.schooltap_students;
drop policy if exists pilot_all_logs on public.schooltap_ride_logs;
drop policy if exists pilot_all_push_subs on public.schooltap_push_subscriptions;
drop policy if exists allow_read_push_subs on public.schooltap_push_subscriptions;
drop policy if exists allow_select_push_subs_all on public.schooltap_push_subscriptions;
drop policy if exists allow_update_push_subs_all on public.schooltap_push_subscriptions;
drop policy if exists schooltap_push_subs_select_all on public.schooltap_push_subscriptions;

-- Older releases also registered a webhook that notified browser subscriptions.
-- Native delivery is requested explicitly after a credentialed vehicle tap.
do $disable_legacy_web_push$
begin
  if exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.schooltap_ride_logs'::regclass
      and tgname = 'schooltap-push-hook' and not tgisinternal
  ) then
    alter table public.schooltap_ride_logs disable trigger "schooltap-push-hook";
  end if;
end;
$disable_legacy_web_push$;
