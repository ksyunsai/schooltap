-- Use the vehicle's enrolled scope for attendance and dispatch. The sales
-- demonstration and earlier single-student pilot retain their own entry paths.
begin;
create view schooltap_guardian_reader_private.hq_students with (security_barrier=true) as
select id,school_id,route_id,name_ko,stop_ko,stop_en,nfc_uid,active_session,last_tap_ms,updated_at
from public.schooltap_students s
where exists (select 1 from schooltap_hq_private.schools h where s.school_id='ST-HQ-'||h.id::text)
with cascaded check option;
create view schooltap_guardian_reader_private.hq_rides with (security_barrier=true) as
select id,school_id,student_id,student_name,vehicle_id,vehicle_name_ko,vehicle_name_en,event_type,
       tagged_at_ms,stop_ko,stop_en,phrase_idx,auto_gps,stamp_direction,stamp_day
from public.schooltap_ride_logs r
where exists (select 1 from schooltap_hq_private.schools h where r.school_id='ST-HQ-'||h.id::text)
  and r.event_type in ('BOARD','ALIGHT') with cascaded check option;
revoke all on schooltap_guardian_reader_private.hq_students,schooltap_guardian_reader_private.hq_rides
  from public,anon,authenticated,service_role;
grant select,update(active_session,last_tap_ms,updated_at) on schooltap_guardian_reader_private.hq_students to service_role;
grant select,insert on schooltap_guardian_reader_private.hq_rides to service_role;

create function public.schooltap_vehicle_reader_status(p_hash text)
returns jsonb language sql stable security invoker set search_path='' as $$
  select coalesce((select jsonb_build_object('status','ok','school_id',c.school_id,
    'vehicle_id',c.vehicle_id,'school_name',h.name)
    from schooltap_guardian_reader_private.credential c left join schooltap_hq_private.schools h
      on c.school_id='ST-HQ-'||h.id::text
    where c.secret_hash=p_hash and c.revoked_at is null and c.expires_at>now()
      and (h.id is not null or (c.school_id='ST-PILOT-D9BA56A6E736' and c.vehicle_id='BUS-01'))),
    jsonb_build_object('status','denied'));
$$;

create or replace function public.schooltap_vehicle_record_scan(p_hash text,p_uid text,p_request_id uuid,p_direction text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  vehicle schooltap_guardian_reader_private.credential%rowtype;
  rider schooltap_guardian_reader_private.hq_students%rowtype;
  recorded schooltap_guardian_reader_private.hq_rides%rowtype;
  pilot jsonb;
  scanned_at timestamptz;
  ms bigint;
  event_name text;
begin
  if coalesce(p_hash,'') !~ '^[0-9a-f]{64}$' or p_request_id is null
    or coalesce(p_uid,'') !~ '^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$'
    or coalesce(p_direction,'') not in ('PICKUP','DROPOFF') then
    return jsonb_build_object('status','invalid');
  end if;
  select * into vehicle from schooltap_guardian_reader_private.credential
    where secret_hash=p_hash and revoked_at is null and expires_at>clock_timestamp() for share;
  if not found then return jsonb_build_object('status','denied'); end if;
  if vehicle.school_id='ST-PILOT-D9BA56A6E736' and vehicle.vehicle_id='BUS-01' then
    pilot:=public.schooltap_pilot_record_scan(p_hash,p_uid,p_request_id,p_direction);
    if pilot->>'status'='saved' then
      select r.student_name,r.phrase_idx into recorded.student_name,recorded.phrase_idx
        from schooltap_guardian_reader_private.pilot_rides r
        where r.id=pilot->>'ride_id' and r.school_id=vehicle.school_id and r.vehicle_id=vehicle.vehicle_id;
      pilot:=pilot||jsonb_build_object('school_id',vehicle.school_id,'vehicle_id',vehicle.vehicle_id,
        'student_name',recorded.student_name,'phrase_idx',recorded.phrase_idx);
    end if;
    return pilot;
  end if;
  if not exists(select from schooltap_hq_private.schools h where vehicle.school_id='ST-HQ-'||h.id::text) then
    return jsonb_build_object('status','denied');
  end if;
  -- The same request ID may arrive before the first response, even with a different card.
  perform pg_advisory_xact_lock(hashtextextended(vehicle.id::text||'/'||p_request_id::text,0));
  select * into rider from schooltap_guardian_reader_private.hq_students s
    where s.school_id=vehicle.school_id and s.route_id=vehicle.vehicle_id and s.nfc_uid=p_uid for update;
  if not found then return jsonb_build_object('status','unknown_tag'); end if;
  select r.* into recorded from schooltap_guardian_reader_private.pilot_requests q
    join schooltap_guardian_reader_private.hq_rides r on r.id=q.ride_id
    where q.credential_id=vehicle.id and q.request_id=p_request_id;
  if found then
    if recorded.student_id<>rider.id or recorded.school_id<>vehicle.school_id or recorded.vehicle_id<>vehicle.vehicle_id
      or recorded.stamp_direction is distinct from p_direction then return jsonb_build_object('status','invalid'); end if;
  else
    scanned_at:=clock_timestamp();
    ms:=floor(extract(epoch from scanned_at)*1000)::bigint;
    if ms-coalesce(rider.last_tap_ms,0)<180000 then return jsonb_build_object('status','duplicate'); end if;
    event_name:=case when rider.active_session is null or rider.active_session='null'::jsonb then 'BOARD' else 'ALIGHT' end;
    insert into schooltap_guardian_reader_private.hq_rides
      (id,school_id,student_id,student_name,vehicle_id,vehicle_name_ko,vehicle_name_en,event_type,
       tagged_at_ms,stop_ko,stop_en,phrase_idx,auto_gps,stamp_direction,stamp_day)
    values('nfc-'||rider.id||'-'||ms,vehicle.school_id,rider.id,rider.name_ko,vehicle.vehicle_id,
      case vehicle.vehicle_id when 'BUS-01' then '1호차' else vehicle.vehicle_id end,
      case vehicle.vehicle_id when 'BUS-01' then 'Bus 1' else vehicle.vehicle_id end,
      event_name,ms,rider.stop_ko,rider.stop_en,floor(random()*20)::integer,false,p_direction,
      (scanned_at at time zone 'Asia/Seoul')::date) returning * into recorded;
    update schooltap_guardian_reader_private.hq_students set
      active_session=case when event_name='BOARD' then jsonb_build_object('boardTimeMs',ms,'vehicleId',vehicle.vehicle_id) end,
      last_tap_ms=ms,updated_at=scanned_at where id=rider.id and school_id=vehicle.school_id;
    insert into schooltap_guardian_reader_private.pilot_requests(credential_id,request_id,ride_id)
      values(vehicle.id,p_request_id,recorded.id);
  end if;
  return jsonb_build_object('status','saved','ride_id',recorded.id,'event',recorded.event_type,
    'at',recorded.tagged_at_ms,'school_id',vehicle.school_id,'vehicle_id',vehicle.vehicle_id,
    'student_name',recorded.student_name,'phrase_idx',recorded.phrase_idx,
    'has_guardian',exists(select from schooltap_guardian.links l where l.school_id=vehicle.school_id and l.student_id=rider.id));
end $$;
revoke all on function public.schooltap_vehicle_reader_status(text),public.schooltap_vehicle_record_scan(text,text,uuid,text)
  from public,anon,authenticated;
grant execute on function public.schooltap_vehicle_reader_status(text),public.schooltap_vehicle_record_scan(text,text,uuid,text)
  to service_role;
commit;
