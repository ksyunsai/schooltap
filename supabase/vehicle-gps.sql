-- Apply after guardian-dashboard.sql and hq-director-operations.sql.
begin;
create schema schooltap_gps_private;
revoke all on schema schooltap_gps_private from public, anon, authenticated;
grant usage on schema schooltap_gps_private to service_role;

-- Keep one trip per academy/vehicle, and only its most recent position.
create table schooltap_gps_private.trips (
  school_id text not null references public.schooltap_schools(id) on delete cascade,
  vehicle_id text not null,
  id uuid not null unique,
  credential_id uuid not null references schooltap_guardian_reader_private.credential(id) on delete cascade,
  direction text not null check (direction in ('PICKUP','DROPOFF')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  sample_at bigint,
  lat double precision,
  lon double precision,
  accuracy double precision,
  primary key (school_id,vehicle_id)
);
-- Deduplicate a delayed start even after its trip has been replaced. These
-- short-lived receipts contain no fixes, stops, or guardian identifiers.
create table schooltap_gps_private.start_receipts (
  id uuid primary key,
  credential_id uuid not null references schooltap_guardian_reader_private.credential(id) on delete cascade,
  expires_at timestamptz not null
);
create index gps_start_receipt_expiry on schooltap_gps_private.start_receipts(expires_at);
create table schooltap_gps_private.stops (
  school_id text not null,
  student_id text not null,
  device_id uuid not null,
  lat double precision not null check(lat between -90 and 90),
  lon double precision not null check(lon between -180 and 180),
  label text check(char_length(label) between 1 and 80),
  primary key (school_id,student_id,device_id),
  foreign key (school_id,student_id,device_id) references schooltap_guardian.links on delete cascade
);
create table schooltap_gps_private.progress (
  trip_id uuid not null references schooltap_gps_private.trips(id) on delete cascade,
  school_id text not null,
  student_id text not null,
  device_id uuid not null,
  stop_lat double precision not null,
  stop_lon double precision not null,
  distance_m double precision not null,
  observed_at bigint not null,
  trend_distance double precision not null,
  trend_at bigint not null,
  trend_accuracy double precision not null,
  near_count smallint not null default 0,
  far_count smallint not null default 0,
  approached_at bigint,
  at_stop_at bigint,
  passed_at bigint,
  primary key (trip_id,school_id,student_id,device_id),
  foreign key (school_id,student_id,device_id) references schooltap_guardian.links on delete cascade
);
create table schooltap_gps_private.alerts (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references schooltap_gps_private.trips(id) on delete cascade,
  school_id text not null,
  student_id text not null,
  device_id uuid not null,
  stop_lat double precision not null,
  stop_lon double precision not null,
  expires_at timestamptz not null,
  lease uuid,
  lease_until timestamptz,
  done boolean not null default false,
  unique (trip_id,school_id,student_id,device_id),
  foreign key (school_id,student_id,device_id) references schooltap_guardian.links on delete cascade
);
alter table schooltap_gps_private.start_receipts enable row level security;
alter table schooltap_gps_private.trips enable row level security;
alter table schooltap_gps_private.stops enable row level security;
alter table schooltap_gps_private.progress enable row level security;
alter table schooltap_gps_private.alerts enable row level security;

create index gps_alerts_by_link on schooltap_gps_private.alerts(school_id,student_id,device_id);
create index gps_progress_by_link on schooltap_gps_private.progress(school_id,student_id,device_id);
create index gps_receipts_by_reader on schooltap_gps_private.start_receipts(credential_id);
create index gps_trips_by_reader on schooltap_gps_private.trips(credential_id);

create view schooltap_gps_private.effective_stops with (security_barrier=true) as
select l.device_id,l.student_id,l.school_id,s.route_id,
  case when o.lat is not null then o.lat when s.stop_lat between -90 and 90 and s.stop_lng between -180 and 180 then s.stop_lat end as lat,
  case when o.lat is not null then o.lon when s.stop_lat between -90 and 90 and s.stop_lng between -180 and 180 then s.stop_lng end as lon,
  case when o.lat is not null then 'guardian' else 'academy' end as source,
  case when o.lat is not null then coalesce(o.label,case when d.lang='en' then 'My stop' else '개인 정류장' end)
    else coalesce(case when d.lang='en' then nullif(s.stop_en,'') end,s.stop_ko,'') end as label,
  (s.active_session is not null and s.active_session<>'null'::jsonb) as on_board
from schooltap_guardian.links l
join public.schooltap_students s on (s.school_id,s.id)=(l.school_id,l.student_id)
join schooltap_guardian.devices d on d.id=l.device_id
left join schooltap_gps_private.stops o on (o.school_id,o.student_id,o.device_id)=(l.school_id,l.student_id,l.device_id);

create function schooltap_gps_private.meters(a_lat double precision,a_lon double precision,b_lat double precision,b_lon double precision)
returns double precision language sql immutable strict parallel safe set search_path='' as $$
  select 12742000.0 * asin(sqrt(least(1.0,
    sin(radians(b_lat-a_lat)/2)^2 + cos(radians(a_lat))*cos(radians(b_lat))*sin(radians(b_lon-a_lon)/2)^2)));
$$;

create function public.schooltap_guardian_stop(p_secret_hash text,p_child_id text,
  p_lat double precision,p_lon double precision,p_label text default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  link schooltap_guardian.links%rowtype;
  label text:=nullif(btrim(p_label),'');
begin
  if (p_lat is null)<>(p_lon is null) or p_lat not between -90 and 90 or p_lon not between -180 and 180
     or char_length(label)>80 then return jsonb_build_object('error','invalid'); end if;
  select l.* into link from schooltap_guardian.devices d join schooltap_guardian.links l on l.device_id=d.id
    join public.schooltap_students s on (s.school_id,s.id)=(l.school_id,l.student_id)
    where d.secret_hash=p_secret_hash and l.student_id=p_child_id for key share of l;
  if not found then return jsonb_build_object('error','denied'); end if;
  perform pg_advisory_xact_lock(hashtextextended('vehicle-gps/'||link.school_id||'/'||s.route_id,0))
    from schooltap_gps_private.effective_stops s
    where (s.school_id,s.student_id,s.device_id)=(link.school_id,link.student_id,link.device_id);
  if p_lat is null then
    delete from schooltap_gps_private.stops where (school_id,student_id,device_id)=(link.school_id,link.student_id,link.device_id);
  else
    insert into schooltap_gps_private.stops(school_id,student_id,device_id,lat,lon,label)
      values(link.school_id,link.student_id,link.device_id,p_lat,p_lon,label)
      on conflict(school_id,student_id,device_id) do update set lat=excluded.lat,lon=excluded.lon,label=excluded.label;
  end if;
  -- Keep the one-alert-per-trip receipt even if the family edits the stop.
  -- Remove evidence from a different stop so reverting cannot resurrect a pass.
  delete from schooltap_gps_private.progress p using schooltap_gps_private.effective_stops s
    where (s.school_id,s.student_id,s.device_id)=(link.school_id,link.student_id,link.device_id)
    and (p.school_id,p.student_id,p.device_id)=(s.school_id,s.student_id,s.device_id)
    and (p.stop_lat,p.stop_lon) is distinct from (s.lat,s.lon);
  update schooltap_gps_private.alerts a set done=true from schooltap_gps_private.effective_stops s
    where (s.school_id,s.student_id,s.device_id)=(link.school_id,link.student_id,link.device_id)
    and (a.school_id,a.student_id,a.device_id)=(s.school_id,s.student_id,s.device_id)
    and (a.stop_lat,a.stop_lon) is distinct from (s.lat,s.lon) and not a.done;
  return jsonb_build_object('ok',true);
end $$;

create function schooltap_gps_private.observe(t schooltap_gps_private.trips,
  s schooltap_gps_private.effective_stops, p_at bigint, p_distance double precision, p_accuracy double precision)
returns void language plpgsql security invoker set search_path='' as $$
declare
  previous schooltap_gps_private.progress%rowtype;
  evidence schooltap_gps_private.progress%rowtype;
  continuous boolean;
  near boolean:=p_distance+p_accuracy<=100;
  far boolean:=p_distance-p_accuracy>=200;
begin
  select * into previous from schooltap_gps_private.progress p
    where (p.trip_id,p.school_id,p.student_id,p.device_id)=(t.id,s.school_id,s.student_id,s.device_id);
  if not found or (previous.stop_lat,previous.stop_lon) is distinct from (s.lat,s.lon) then
    previous:=null;
  end if;
  continuous:=coalesce(p_at-previous.observed_at between 4000 and 90000,false);
  evidence:=previous;
  evidence.distance_m:=p_distance;
  evidence.observed_at:=p_at;
  -- Measure net closing distance over up to 90 seconds, so slow traffic can
  -- qualify across several fixes. Re-anchor at the furthest recent position.
  if not continuous or evidence.trend_at is null then
    evidence.trend_distance:=p_distance; evidence.trend_at:=p_at; evidence.trend_accuracy:=p_accuracy;
  elsif p_at-evidence.trend_at>90000 then
    evidence.trend_distance:=previous.distance_m; evidence.trend_at:=previous.observed_at; evidence.trend_accuracy:=t.accuracy;
  end if;
  if p_distance>=evidence.trend_distance then
    evidence.trend_distance:=p_distance; evidence.trend_at:=p_at; evidence.trend_accuracy:=p_accuracy;
  end if;
  if not continuous and previous.passed_at is null then
    -- A GPS blackout must not be mistaken for an observed departure.
    evidence.at_stop_at:=null;
    evidence.near_count:=0;
    evidence.far_count:=0;
  end if;
  if evidence.passed_at is null then
    evidence.near_count:=case when near then least(2,coalesce(evidence.near_count,0)+1) else 0 end;
    if evidence.near_count=2 and evidence.at_stop_at is null then evidence.at_stop_at:=p_at; end if;
    evidence.far_count:=case when far and evidence.at_stop_at is not null
      then least(2,coalesce(evidence.far_count,0)+1) else 0 end;
    if evidence.far_count=2 then evidence.passed_at:=p_at; end if;
    if evidence.approached_at is null and evidence.at_stop_at is null and continuous
      and p_distance+p_accuracy<=2000 and p_distance-p_accuracy>=300
      and previous.distance_m>p_distance
      and evidence.trend_distance-p_distance>greatest(30,p_accuracy+evidence.trend_accuracy)
      and (t.direction='DROPOFF' or not s.on_board) then
      evidence.approached_at:=p_at;
      insert into schooltap_gps_private.alerts(trip_id,school_id,student_id,device_id,stop_lat,stop_lon,expires_at)
        values(t.id,s.school_id,s.student_id,s.device_id,s.lat,s.lon,to_timestamp(p_at/1000.0)+interval '2 minutes')
        on conflict(trip_id,school_id,student_id,device_id) do nothing;
    end if;
  end if;
  insert into schooltap_gps_private.progress(trip_id,school_id,student_id,device_id,stop_lat,stop_lon,
    distance_m,observed_at,trend_distance,trend_at,trend_accuracy,near_count,far_count,approached_at,at_stop_at,passed_at)
    values(t.id,s.school_id,s.student_id,s.device_id,s.lat,s.lon,p_distance,p_at,
      evidence.trend_distance,evidence.trend_at,evidence.trend_accuracy,coalesce(evidence.near_count,0),coalesce(evidence.far_count,0),evidence.approached_at,evidence.at_stop_at,evidence.passed_at)
    on conflict(trip_id,school_id,student_id,device_id) do update set
      stop_lat=excluded.stop_lat,stop_lon=excluded.stop_lon,distance_m=excluded.distance_m,observed_at=excluded.observed_at,
      trend_distance=excluded.trend_distance,trend_at=excluded.trend_at,trend_accuracy=excluded.trend_accuracy,
      near_count=excluded.near_count,far_count=excluded.far_count,approached_at=excluded.approached_at,
      at_stop_at=excluded.at_stop_at,passed_at=excluded.passed_at;
end $$;

create function public.schooltap_vehicle_gps(p_hash text,p_action text,p_trip uuid,p_direction text default null,
  p_lat double precision default null,p_lon double precision default null,p_accuracy double precision default null,p_at bigint default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  vehicle schooltap_guardian_reader_private.credential%rowtype;
  t schooltap_gps_private.trips%rowtype;
  s schooltap_gps_private.effective_stops%rowtype;
  ms bigint:=(extract(epoch from clock_timestamp())*1000)::bigint;
  elapsed bigint;
  direction_name text:=upper(p_direction);
begin
  if p_trip is null or p_action is null or p_action not in ('start','sample','end')
    or (p_action='start' and coalesce(direction_name,'') not in ('PICKUP','DROPOFF')) then
    return jsonb_build_object('status','invalid'); end if;
  select c.* into vehicle from schooltap_guardian_reader_private.credential c where c.secret_hash=p_hash
    and c.revoked_at is null and c.expires_at>now()
    and (exists(select from schooltap_hq_private.operational_schools h where h.public_id=c.school_id)
      or (c.school_id='ST-PILOT-D9BA56A6E736' and c.vehicle_id='BUS-01')) for share of c;
  if not found then return jsonb_build_object('status','denied'); end if;
  perform pg_advisory_xact_lock(hashtextextended('vehicle-gps/'||vehicle.school_id||'/'||vehicle.vehicle_id,0));
  select * into t from schooltap_gps_private.trips where (school_id,vehicle_id)=(vehicle.school_id,vehicle.vehicle_id) for update;
  if p_action='start' then
    if t.id=p_trip then
      if t.credential_id<>vehicle.id or t.direction<>direction_name then return jsonb_build_object('status','invalid'); end if;
      if t.ended_at is not null or t.started_at<=now()-interval '6 hours' then return jsonb_build_object('status','inactive'); end if;
    else
      if t.ended_at is null and t.started_at>now()-interval '6 hours'
        and coalesce(to_timestamp(t.sample_at/1000.0),t.started_at)>now()-interval '10 minutes'
        and exists (select from schooltap_guardian_reader_private.credential c where c.id=t.credential_id
          and c.revoked_at is null and c.expires_at>now()) then return jsonb_build_object('status','busy'); end if;
      -- Check before removing any previous row. A collision on another vehicle cannot replace either trip.
      perform pg_advisory_xact_lock(hashtextextended('vehicle-gps-trip/'||p_trip::text,0));
      delete from schooltap_gps_private.start_receipts where expires_at<=now();
      if exists(select from schooltap_gps_private.start_receipts where id=p_trip)
        or exists(select from schooltap_gps_private.trips where id=p_trip) then return jsonb_build_object('status','inactive'); end if;
      insert into schooltap_gps_private.start_receipts(id,credential_id,expires_at) values(p_trip,vehicle.id,vehicle.expires_at);
      delete from schooltap_gps_private.trips where id=t.id;
      insert into schooltap_gps_private.trips(school_id,vehicle_id,id,credential_id,direction)
        values(vehicle.school_id,vehicle.vehicle_id,p_trip,vehicle.id,direction_name) returning * into t;
    end if;
  else
    if t.id is distinct from p_trip or t.credential_id is distinct from vehicle.id then return jsonb_build_object('status','inactive'); end if;
    if p_action='end' then
      update schooltap_gps_private.trips set ended_at=coalesce(ended_at,now()),lat=null,lon=null,accuracy=null where id=t.id;
    else
      if t.ended_at is not null or t.started_at<=now()-interval '6 hours' then return jsonb_build_object('status','inactive'); end if;
      if p_lat is null or p_lat not between -90 and 90 or p_lon is null or p_lon not between -180 and 180
        or p_accuracy is null or p_accuracy<0 or p_at is null then return jsonb_build_object('status','invalid'); end if;
      if p_accuracy not between 0 and 50 or p_at not between ms-90000 and ms+10000
        or p_at<(extract(epoch from t.started_at)*1000)::bigint-5000 then return jsonb_build_object('status','ignored'); end if;
      elapsed:=p_at-t.sample_at;
      if elapsed<4000 or (elapsed<=90000 and schooltap_gps_private.meters(t.lat,t.lon,p_lat,p_lon)>
        55.0*elapsed/1000.0+t.accuracy+p_accuracy) then return jsonb_build_object('status','ignored'); end if;
      for s in select * from schooltap_gps_private.effective_stops
        where school_id=vehicle.school_id and route_id=vehicle.vehicle_id and lat is not null
      loop
        perform schooltap_gps_private.observe(t,s,p_at,schooltap_gps_private.meters(p_lat,p_lon,s.lat,s.lon),p_accuracy);
      end loop;
      update schooltap_gps_private.trips set lat=p_lat,lon=p_lon,accuracy=p_accuracy,sample_at=p_at where id=t.id;
    end if;
  end if;
  return jsonb_build_object('status','ok','trip_id',t.id,'direction',t.direction);
end $$;

create function schooltap_gps_private.child_status(p_device uuid,p_school text,p_child text)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare
  s schooltap_gps_private.effective_stops%rowtype;
  t schooltap_gps_private.trips%rowtype;
  p schooltap_gps_private.progress%rowtype;
  ms bigint:=(extract(epoch from now())*1000)::bigint;
  active boolean;
  fresh boolean;
  state text;
begin
  select * into s from schooltap_gps_private.effective_stops where (device_id,school_id,student_id)=(p_device,p_school,p_child);
  if not found then return null; end if;
  select tr.* into t from schooltap_gps_private.trips tr join schooltap_guardian_reader_private.credential c on c.id=tr.credential_id
    where (tr.school_id,tr.vehicle_id)=(s.school_id,s.route_id) and c.revoked_at is null and c.expires_at>now()
      and tr.started_at>now()-interval '6 hours';
  select * into p from schooltap_gps_private.progress g where (g.trip_id,g.school_id,g.student_id,g.device_id)=(t.id,p_school,p_child,p_device)
    and (g.stop_lat,g.stop_lon)=(s.lat,s.lon);
  active:=t.id is not null and t.ended_at is null;
  fresh:=active and coalesce(t.sample_at>=ms-90000,false);
  state:=case when s.lat is null then 'NO_STOP'
    when p.passed_at is not null then 'PASSED' when not active then 'OFF'
    when t.sample_at is null then 'WAITING' when not fresh then 'STALE'
    when p.at_stop_at is not null then 'AT_STOP'
    when p.approached_at is not null and p.distance_m<=2000 then 'APPROACHING' else 'TRACKING' end;
  return jsonb_build_object('state',state,'active',active,'trip_id',t.id,'direction',t.direction,
    'started_at',(extract(epoch from t.started_at)*1000)::bigint,'ended_at',(extract(epoch from t.ended_at)*1000)::bigint,
    'updated_at',t.sample_at,'stop',case when s.lat is not null then jsonb_build_object('lat',s.lat,'lon',s.lon,'label',s.label,'source',s.source) end,
    'bus',case when fresh then jsonb_build_object('lat',t.lat,'lon',t.lon,'at',t.sample_at) end,
    'distance_m',case when fresh and s.lat is not null then round(schooltap_gps_private.meters(t.lat,t.lon,s.lat,s.lon))::integer end,
    'at_stop_at',p.at_stop_at,'passed_at',p.passed_at);
end $$;

create function public.schooltap_gps_claim(p_hash text,p_trip uuid)
returns jsonb language sql volatile security invoker set search_path='' as $$
  with ready as (
    select a.id,d.token,d.lang from schooltap_gps_private.alerts a
    join schooltap_gps_private.trips t on t.id=a.trip_id
    join schooltap_guardian_reader_private.credential c on c.id=t.credential_id and c.secret_hash=p_hash
    join schooltap_gps_private.effective_stops s on (s.school_id,s.student_id,s.device_id,s.route_id)=(a.school_id,a.student_id,a.device_id,t.vehicle_id)
      and (a.stop_lat,a.stop_lon)=(s.lat,s.lon)
    join schooltap_gps_private.progress g on (g.trip_id,g.school_id,g.student_id,g.device_id)=(a.trip_id,a.school_id,a.student_id,a.device_id)
      and (g.stop_lat,g.stop_lon)=(s.lat,s.lon)
    join schooltap_guardian.devices d on d.id=a.device_id
    where a.trip_id=p_trip and t.ended_at is null and t.started_at>now()-interval '6 hours'
      and t.sample_at>=extract(epoch from (now()-interval '90 seconds'))*1000
      and t.school_id=s.school_id and c.revoked_at is null and c.expires_at>now() and d.token is not null
      and g.at_stop_at is null and g.passed_at is null and g.distance_m between 300 and 2000
      and (t.direction='DROPOFF' or not s.on_board)
      and not a.done and a.expires_at>clock_timestamp() and (a.lease_until is null or a.lease_until<=clock_timestamp())
    order by a.expires_at,a.id limit 12 for update of a skip locked
  ), leased as (
    update schooltap_gps_private.alerts a set lease=gen_random_uuid(),lease_until=clock_timestamp()+interval '90 seconds'
    from ready r where r.id=a.id returning a.id as event_id,a.lease as lease_id,a.device_id as binding_id,a.student_id as child_id,r.token,r.lang,
      (extract(epoch from a.expires_at)*1000)::bigint as expires_at_ms
  ) select coalesce(jsonb_agg(to_jsonb(leased)),'[]'::jsonb) from leased;
$$;

create function public.schooltap_gps_finish(p_event uuid,p_lease uuid,p_sent boolean)
returns boolean language sql volatile security invoker set search_path='' as $$
  with modified as (
    update schooltap_gps_private.alerts set done=p_sent,lease=null,lease_until=clock_timestamp()+interval '5 seconds'
    where id=p_event and lease=p_lease and not done and p_sent is not null returning true
  ) select exists(select from modified);
$$;

create or replace function public.schooltap_guardian_dashboard(p_secret_hash text)
returns jsonb language sql stable security invoker set search_path='' as $$
  select jsonb_build_object('children',coalesce((
    select jsonb_agg(jsonb_build_object(
      'gps',schooltap_gps_private.child_status(d.id,c.school_id,c.id),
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

revoke all on all tables in schema schooltap_gps_private from public,anon,authenticated,service_role;
grant select,insert,delete on schooltap_gps_private.start_receipts to service_role;
grant select,insert,update,delete on schooltap_gps_private.trips,schooltap_gps_private.stops,
  schooltap_gps_private.progress,schooltap_gps_private.alerts to service_role;
grant select on schooltap_gps_private.effective_stops to service_role;
revoke all on all functions in schema schooltap_gps_private from public,anon,authenticated;
grant execute on all functions in schema schooltap_gps_private to service_role;
revoke all on function public.schooltap_guardian_dashboard(text),
  public.schooltap_guardian_stop(text,text,double precision,double precision,text),
  public.schooltap_vehicle_gps(text,text,uuid,text,double precision,double precision,double precision,bigint),
  public.schooltap_gps_claim(text,uuid),public.schooltap_gps_finish(uuid,uuid,boolean)
  from public,anon,authenticated;
grant execute on function public.schooltap_guardian_dashboard(text),
  public.schooltap_guardian_stop(text,text,double precision,double precision,text),
  public.schooltap_vehicle_gps(text,text,uuid,text,double precision,double precision,double precision,bigint),
  public.schooltap_gps_claim(text,uuid),public.schooltap_gps_finish(uuid,uuid,boolean)
  to service_role;
commit;
