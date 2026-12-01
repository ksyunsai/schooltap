-- Preserve guardian scope and custom route names; supply localized fallback text for Bus 2.
create or replace view schooltap_guardian.dashboard_children with (security_barrier=true) as
select l.device_id,l.school_id,s.id,s.name_ko,s.name_en,s.stop_ko,s.stop_en,s.route_id,
       a.name_ko as school_ko,a.name_en as school_en,coalesce(nullif(route.item->>'nameKo',''),case when s.route_id='BUS-02' then '2호차' end) as vehicle_ko,
       coalesce(nullif(route.item->>'nameEn',''),case when s.route_id='BUS-02' then 'Bus 2' end) as vehicle_en,
       (s.active_session is not null and s.active_session<>'null'::jsonb) as on_board
from schooltap_guardian.links l
join public.schooltap_students s on (s.school_id,s.id)=(l.school_id,l.student_id)
join public.schooltap_schools a on a.id=l.school_id
left join lateral (select item from jsonb_array_elements(
  case when jsonb_typeof(a.routes)='array' then a.routes else '[]'::jsonb end) item
  where item->>'id'=s.route_id limit 1) route on true;

create or replace view schooltap_guardian.dashboard_rides with (security_barrier=true) as
select l.device_id,l.school_id,l.student_id,r.id,r.event_type,r.tagged_at_ms,r.vehicle_id,
       case when r.vehicle_id='BUS-02' and coalesce(nullif(r.vehicle_name_ko,''),'BUS-02')='BUS-02'
         then '2호차' else r.vehicle_name_ko end as vehicle_name_ko,
       case when r.vehicle_id='BUS-02' and coalesce(nullif(r.vehicle_name_en,''),'BUS-02')='BUS-02'
         then 'Bus 2' else r.vehicle_name_en end as vehicle_name_en,r.stop_ko,r.stop_en,r.stamp_day,r.stamp_direction
from schooltap_guardian.links l
join public.schooltap_ride_logs r on (r.school_id,r.student_id)=(l.school_id,l.student_id)
where r.event_type in ('BOARD','ALIGHT') and r.tagged_at_ms>0;

