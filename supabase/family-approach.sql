-- GPS evidence stays per student and stop. Delivery identity belongs to a phone on one vehicle trip.
create table schooltap_gps_private.family_approaches (
  trip_id uuid not null references schooltap_gps_private.trips(id) on delete cascade,
  device_id uuid not null references schooltap_guardian.devices(id) on delete cascade,
  event_id uuid not null unique,
  selected_alert uuid, lease uuid, lease_until timestamptz, done boolean not null default false,
  primary key(trip_id,device_id)
);
create index gps_family_approach_device on schooltap_gps_private.family_approaches(device_id);
create index gps_alert_by_trip_device on schooltap_gps_private.alerts(trip_id,device_id,expires_at);
alter table schooltap_gps_private.family_approaches enable row level security;
revoke all on schooltap_gps_private.family_approaches from public,anon,authenticated,service_role;
grant select,insert,update on schooltap_gps_private.family_approaches to service_role;

-- Preserve old accepted or in-flight delivery IDs (the phone already uses these for replay protection).
-- A stop edit may cancel a never-leased child row; that alone does not consume its sibling's alert.
lock table schooltap_gps_private.alerts in share row exclusive mode;
insert into schooltap_gps_private.family_approaches(trip_id,device_id,event_id,selected_alert,lease,lease_until,done)
select distinct on (trip_id,device_id) trip_id,device_id,id,id,lease,lease_until,done and lease_until is not null
from schooltap_gps_private.alerts
order by trip_id,device_id,(done and lease_until is not null) desc,(lease is not null) desc,expires_at,id;

create or replace function public.schooltap_gps_claim(p_hash text,p_trip uuid)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from schooltap_gps_private.trips t join schooltap_guardian_reader_private.credential c
    on c.id=t.credential_id where t.id=p_trip and c.secret_hash=p_hash and c.revoked_at is null
    and c.expires_at>now() and t.ended_at is null and t.started_at>now()-interval '6 hours') then return '[]'::jsonb; end if;
  insert into schooltap_gps_private.family_approaches(trip_id,device_id,event_id)
    select distinct on (a.device_id) a.trip_id,a.device_id,a.id from schooltap_gps_private.alerts a
    where a.trip_id=p_trip and not a.done and a.expires_at>clock_timestamp()
      and not exists(select from schooltap_gps_private.family_approaches f where (f.trip_id,f.device_id)=(a.trip_id,a.device_id))
    order by a.device_id,a.expires_at,a.student_id,a.id on conflict(trip_id,device_id) do nothing;
  with ready as materialized (
    select f.event_id,chosen.id,chosen.student_id,chosen.expires_at,d.token,d.lang
    from schooltap_gps_private.family_approaches f
    join schooltap_gps_private.trips t on t.id=f.trip_id
    join schooltap_guardian_reader_private.credential c on c.id=t.credential_id and c.secret_hash=p_hash
    join schooltap_guardian.devices d on d.id=f.device_id and d.token is not null
    cross join lateral (
      select a.id,a.student_id,a.expires_at from schooltap_gps_private.alerts a
      join schooltap_gps_private.effective_stops s on (s.school_id,s.student_id,s.device_id,s.route_id)
        =(a.school_id,a.student_id,a.device_id,t.vehicle_id) and (s.lat,s.lon)=(a.stop_lat,a.stop_lon)
      join schooltap_gps_private.progress g on (g.trip_id,g.school_id,g.student_id,g.device_id)
        =(a.trip_id,a.school_id,a.student_id,a.device_id) and (g.stop_lat,g.stop_lon)=(s.lat,s.lon)
      where (a.trip_id,a.device_id)=(f.trip_id,f.device_id) and a.school_id=t.school_id
        and not a.done and a.expires_at>clock_timestamp() and g.at_stop_at is null and g.passed_at is null
        and g.distance_m between 300 and 2000 and (t.direction='DROPOFF' or not s.on_board)
      order by a.expires_at,a.student_id,a.id limit 1
    ) chosen
    where f.trip_id=p_trip and not f.done and (f.lease_until is null or f.lease_until<=clock_timestamp())
      and t.ended_at is null and t.started_at>now()-interval '6 hours' and c.revoked_at is null and c.expires_at>now()
      and t.sample_at>=extract(epoch from (now()-interval '90 seconds'))*1000
    order by chosen.expires_at,f.event_id limit 12 for update of f skip locked
  ), leased as (
    update schooltap_gps_private.family_approaches f set selected_alert=r.id,lease=gen_random_uuid(),
      lease_until=clock_timestamp()+interval '90 seconds' from ready r where f.event_id=r.event_id
    returning f.event_id,f.lease as lease_id,f.device_id as binding_id,r.student_id as child_id,r.token,r.lang,
      (extract(epoch from r.expires_at)*1000)::bigint as expires_at_ms
  ) select coalesce(jsonb_agg(to_jsonb(leased)),'[]'::jsonb) into result from leased;
  return result;
end $$;

create or replace function public.schooltap_gps_finish(p_event uuid,p_lease uuid,p_sent boolean)
returns boolean language plpgsql volatile security invoker set search_path='' as $$
declare child_event uuid;
begin
  update schooltap_gps_private.family_approaches set done=p_sent,lease=null,lease_until=clock_timestamp()+interval '5 seconds'
    where event_id=p_event and lease=p_lease and not done and p_sent is not null returning selected_alert into child_event;
  if not found then return false; end if;
  if p_sent then update schooltap_gps_private.alerts set done=true where id=child_event; end if;
  return true;
end $$;
