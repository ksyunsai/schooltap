begin;

-- The projections join on both academy and student, including for older pairings.
-- Neither projection exposes a keyring UID, invitation, FCM token, or another student's data
-- to the public Data API. The dashboard RPC is callable only by the authenticated Edge service.
create view schooltap_guardian.dashboard_children with (security_barrier=true) as
select l.device_id,l.school_id,s.id,s.name_ko,s.name_en,s.stop_ko,s.stop_en,s.route_id,
       a.name_ko as school_ko,a.name_en as school_en,route.item->>'nameKo' as vehicle_ko,
       route.item->>'nameEn' as vehicle_en,
       (s.active_session is not null and s.active_session<>'null'::jsonb) as on_board
from schooltap_guardian.links l
join public.schooltap_students s on (s.school_id,s.id)=(l.school_id,l.student_id)
join public.schooltap_schools a on a.id=l.school_id
left join lateral (select item from jsonb_array_elements(
  case when jsonb_typeof(a.routes)='array' then a.routes else '[]'::jsonb end) item
  where item->>'id'=s.route_id limit 1) route on true;

create view schooltap_guardian.dashboard_rides with (security_barrier=true) as
select l.device_id,l.school_id,l.student_id,r.id,r.event_type,r.tagged_at_ms,r.vehicle_id,
       r.vehicle_name_ko,r.vehicle_name_en,r.stop_ko,r.stop_en,r.stamp_day,r.stamp_direction
from schooltap_guardian.links l
join public.schooltap_ride_logs r on (r.school_id,r.student_id)=(l.school_id,l.student_id)
where r.event_type in ('BOARD','ALIGHT') and r.tagged_at_ms>0;

-- Match the original stamp card: keep the balance before the policy change and
-- credit one pickup and one drop-off each service day starting December 1.
create function schooltap_guardian.dashboard_stamp_keys(p_device uuid,p_school text,p_child text)
returns setof text language plpgsql stable security invoker set search_path='' as $$
declare
  tap record;
  last_accepted bigint;
begin
  for tap in select r.id,r.tagged_at_ms,r.stamp_day,r.stamp_direction from schooltap_guardian.dashboard_rides r
    where (r.device_id,r.school_id,r.student_id)=(p_device,p_school,p_child)
      and r.id='nfc-'||r.student_id||'-'||r.tagged_at_ms::text
    order by r.tagged_at_ms,r.id
  loop
    if last_accepted is not null and tap.tagged_at_ms-last_accepted<180000 then continue; end if;
    last_accepted:=tap.tagged_at_ms;
    if coalesce(tap.stamp_day,(to_timestamp(tap.tagged_at_ms/1000.0) at time zone 'Asia/Seoul')::date)<date '2026-12-01' then
      return next tap.id;
    elsif tap.stamp_day is not null and tap.stamp_direction in ('PICKUP','DROPOFF') then
      return next tap.stamp_day::text||'/'||tap.stamp_direction;
    end if;
  end loop;
end $$;

create function public.schooltap_guardian_dashboard(p_secret_hash text)
returns jsonb language sql stable security invoker set search_path='' as $$
  select jsonb_build_object('children',coalesce((
    select jsonb_agg(jsonb_build_object(
      'id',c.id,'name',coalesce(case when d.lang='en' then nullif(c.name_en,'') end,c.name_ko),
      'school_name',coalesce(case when d.lang='en' then nullif(c.school_en,'') end,c.school_ko),
      'stop',coalesce(case when d.lang='en' then nullif(c.stop_en,'') end,c.stop_ko,''),
      'vehicle_id',coalesce(c.route_id,''),
      'vehicle_name',coalesce(case when d.lang='en' then nullif(c.vehicle_en,'') end,nullif(c.vehicle_ko,''),
        case when c.route_id='BUS-01' then case d.lang when 'en' then 'Bus 1' else '1호차' end end,c.route_id,''),
      'status',case when c.on_board then 'ON_BOARD' when recent.rides->0->>'event_type'='BOARD' then 'ON_BOARD'
        when recent.rides->0->>'event_type'='ALIGHT' then 'ALIGHTED' else 'NO_RECORD' end,
      'stamps',(select count(distinct stamp_key) from schooltap_guardian.dashboard_stamp_keys(d.id,c.school_id,c.id) as stamp_key),
      'rides',coalesce(recent.rides,'[]'::jsonb)
    ) order by c.school_ko,c.name_ko,c.id)
    from schooltap_guardian.dashboard_children c
    cross join lateral (select jsonb_agg(jsonb_build_object(
      'event_type',r.event_type,'tagged_at_ms',r.tagged_at_ms,'vehicle_id',coalesce(r.vehicle_id,''),
      'vehicle_name',coalesce(case when d.lang='en' then nullif(r.vehicle_name_en,'') end,nullif(r.vehicle_name_ko,''),r.vehicle_id,''),
      'stop',coalesce(case when d.lang='en' then nullif(r.stop_en,'') end,r.stop_ko,'')
    ) order by r.tagged_at_ms desc,r.id desc) as rides from (
      select h.* from schooltap_guardian.dashboard_rides h
      where (h.device_id,h.school_id,h.student_id)=(d.id,c.school_id,c.id)
      order by h.tagged_at_ms desc,h.id desc limit 30) r) recent
    where c.device_id=d.id),'[]'::jsonb))
  from schooltap_guardian.devices d where d.secret_hash=p_secret_hash;
$$;
revoke all on schooltap_guardian.dashboard_children,schooltap_guardian.dashboard_rides from public,anon,authenticated,service_role;
grant select on schooltap_guardian.dashboard_children,schooltap_guardian.dashboard_rides to service_role;
revoke all on function schooltap_guardian.dashboard_stamp_keys(uuid,text,text),public.schooltap_guardian_dashboard(text)
  from public,anon,authenticated;
grant execute on function schooltap_guardian.dashboard_stamp_keys(uuid,text,text),public.schooltap_guardian_dashboard(text) to service_role;
commit;
