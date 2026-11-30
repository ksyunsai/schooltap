-- The protected vehicle compatibility path serves the existing artificial pilot rider only.
create view schooltap_guardian_reader_private.pilot_student with (security_barrier=true) as
select id, school_id, route_id, name_ko, stop_ko, stop_en, nfc_uid, active_session, last_tap_ms, updated_at
from public.schooltap_students
where school_id='ST-PILOT-D9BA56A6E736' and id='pilot-child-d9ba56a6e73642838c8d88430172afde'
  and route_id='BUS-01' with cascaded check option;
revoke all on schooltap_guardian_reader_private.pilot_student from public,anon,authenticated,service_role;
grant select, update(active_session,last_tap_ms,updated_at) on schooltap_guardian_reader_private.pilot_student to service_role;

create view schooltap_guardian_reader_private.pilot_rides with (security_barrier=true) as
select id,school_id,student_id,student_name,vehicle_id,vehicle_name_ko,vehicle_name_en,event_type,tagged_at_ms,
       stop_ko,stop_en,phrase_idx,auto_gps,stamp_direction,stamp_day
from public.schooltap_ride_logs
where school_id='ST-PILOT-D9BA56A6E736' and student_id='pilot-child-d9ba56a6e73642838c8d88430172afde'
  and vehicle_id='BUS-01' and event_type in ('BOARD','ALIGHT') with cascaded check option;
revoke all on schooltap_guardian_reader_private.pilot_rides from public,anon,authenticated,service_role;
grant select, insert on schooltap_guardian_reader_private.pilot_rides to service_role;

create table schooltap_guardian_reader_private.pilot_requests (
  credential_id uuid not null references schooltap_guardian_reader_private.credential(id) on delete cascade,
  request_id uuid not null,
  ride_id text not null references public.schooltap_ride_logs(id) on delete cascade,
  primary key(credential_id,request_id)
);
alter table schooltap_guardian_reader_private.pilot_requests enable row level security;
revoke all on schooltap_guardian_reader_private.pilot_requests from public,anon,authenticated,service_role;
grant select,insert on schooltap_guardian_reader_private.pilot_requests to service_role;

create function public.schooltap_pilot_record_scan(p_hash text,p_uid text,p_request_id uuid,p_direction text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  v_credential_id uuid;
  rider schooltap_guardian_reader_private.pilot_student%rowtype;
  prior schooltap_guardian_reader_private.pilot_rides%rowtype;
  scanned_at timestamptz;
  ms bigint;
  event_name text;
  ride_key text;
begin
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' or p_request_id is null
     or p_uid is null or p_uid !~ '^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$'
     or p_direction is null or p_direction not in ('PICKUP','DROPOFF') then
    return jsonb_build_object('status','invalid');
  end if;
  select c.id into v_credential_id from schooltap_guardian_reader_private.credential c
  where c.secret_hash=p_hash and c.school_id='ST-PILOT-D9BA56A6E736' and c.vehicle_id='BUS-01'
    and c.expires_at>clock_timestamp() and c.revoked_at is null for share;
  if not found then return jsonb_build_object('status','denied'); end if;
  -- All credentials for the same vehicle contend on the same rider, including retries.
  select s.* into rider from schooltap_guardian_reader_private.pilot_student s for update;
  if not found or upper(replace(coalesce(rider.nfc_uid,''),':',''))<>p_uid then
    return jsonb_build_object('status','unknown_tag');
  end if;
  select r.* into prior from schooltap_guardian_reader_private.pilot_requests q
  join schooltap_guardian_reader_private.pilot_rides r on r.id=q.ride_id
  where q.credential_id=v_credential_id and q.request_id=p_request_id;
  if found then
    return jsonb_build_object('status','saved','ride_id',prior.id,'event',prior.event_type,'at',prior.tagged_at_ms);
  end if;
  scanned_at:=clock_timestamp();
  ms:=floor(extract(epoch from scanned_at)*1000)::bigint;
  if ms-coalesce(rider.last_tap_ms,0)<180000 then
    return jsonb_build_object('status','duplicate');
  end if;
  event_name:=case when rider.active_session is null or rider.active_session='null'::jsonb then 'BOARD' else 'ALIGHT' end;
  ride_key:='nfc-'||rider.id||'-'||ms;
  insert into schooltap_guardian_reader_private.pilot_rides
    (id,school_id,student_id,student_name,vehicle_id,vehicle_name_ko,vehicle_name_en,event_type,tagged_at_ms,
     stop_ko,stop_en,phrase_idx,auto_gps,stamp_direction,stamp_day)
  values(ride_key,rider.school_id,rider.id,rider.name_ko,rider.route_id,'1호차','Bus 1',event_name,ms,
         rider.stop_ko,rider.stop_en,floor(random()*20)::integer,false,p_direction,(scanned_at at time zone 'Asia/Seoul')::date);
  update schooltap_guardian_reader_private.pilot_student set
    active_session=case when event_name='BOARD' then jsonb_build_object('boardTimeMs',ms,'vehicleId',rider.route_id) end,
    last_tap_ms=ms,updated_at=scanned_at where id=rider.id;
  insert into schooltap_guardian_reader_private.pilot_requests values(v_credential_id,p_request_id,ride_key);
  return jsonb_build_object('status','saved','ride_id',ride_key,'event',event_name,'at',ms);
end;
$$;
revoke all on function public.schooltap_pilot_record_scan(text,text,uuid,text) from public,anon,authenticated;
grant execute on function public.schooltap_pilot_record_scan(text,text,uuid,text) to service_role;
