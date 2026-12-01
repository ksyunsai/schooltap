-- Apply after vehicle-gps.sql. Recovery shares its per-vehicle lock and credential scope.
create or replace function public.schooltap_vehicle_trip_control(
  p_hash text, p_action text, p_trip uuid default null, p_direction text default null, p_ticket text default null
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  vehicle schooltap_guardian_reader_private.credential%rowtype;
  t schooltap_gps_private.trips%rowtype;
  last_signal timestamptz;
  checked_at timestamptz;
  ticket text;
  result jsonb;
begin
  if p_action is null or p_action not in ('current','replace_stale')
    or (p_action='current' and (p_trip is not null or p_direction is not null or p_ticket is not null))
    or (p_action='replace_stale' and (p_trip is null or coalesce(p_direction,'') not in ('PICKUP','DROPOFF')
        or coalesce(p_ticket,'') !~ '^[0-9a-f]{64}$')) then
    return jsonb_build_object('status','invalid');
  end if;
  select c.* into vehicle from schooltap_guardian_reader_private.credential c
    where c.secret_hash=p_hash and c.revoked_at is null and c.expires_at>now()
      and (exists(select from schooltap_hq_private.operational_schools h where h.public_id=c.school_id)
        or (c.school_id='ST-PILOT-D9BA56A6E736' and c.vehicle_id='BUS-01')) for share of c;
  if not found then return jsonb_build_object('status','denied'); end if;
  perform pg_advisory_xact_lock(hashtextextended('vehicle-gps/'||vehicle.school_id||'/'||vehicle.vehicle_id,0));
  select * into t from schooltap_gps_private.trips where (school_id,vehicle_id)=(vehicle.school_id,vehicle.vehicle_id) for update;
  checked_at:=clock_timestamp();
  if not found or t.ended_at is not null or t.started_at<=checked_at-interval '6 hours'
    or not exists(select from schooltap_guardian_reader_private.credential c
      where c.id=t.credential_id and c.revoked_at is null and c.expires_at>checked_at) then
    if p_action='current' then return jsonb_build_object('status','ok','state','idle'); end if;
    return jsonb_build_object('status','changed');
  end if;
  if t.credential_id=vehicle.id then
    if p_action='current' then
      return jsonb_build_object('status','ok','state','owned','trip_id',t.id,'direction',t.direction);
    end if;
    -- The exact start can be retried if its response was lost.
    if p_trip=t.id and p_direction=t.direction then
      return jsonb_build_object('status','ok','trip_id',t.id,'direction',t.direction);
    end if;
    return jsonb_build_object('status','changed');
  end if;
  last_signal:=coalesce(to_timestamp(t.sample_at/1000.0),t.started_at);
  -- The comparison includes the last accepted fix. A newer report invalidates the operator's confirmation.
  ticket:=encode(sha256(convert_to('vehicle-trip-restart/v1/'||vehicle.id::text||'/'||t.id::text||'/'||
    t.credential_id::text||'/'||coalesce(t.sample_at::text,'start'),'UTF8')),'hex');
  if p_action='current' then
    if last_signal<=checked_at-interval '10 minutes' then return jsonb_build_object('status','ok','state','idle'); end if;
    if last_signal<=checked_at-interval '2 minutes' then
      return jsonb_build_object('status','ok','state','stale','ticket',ticket);
    end if;
    return jsonb_build_object('status','ok','state','busy');
  end if;
  if p_trip=t.id or p_ticket<>ticket or last_signal>checked_at-interval '2 minutes' then
    return jsonb_build_object('status','changed');
  end if;
  -- End the old trip only if creating the replacement succeeds under the same lock.
  begin
    update schooltap_gps_private.trips set ended_at=checked_at,lat=null,lon=null,accuracy=null where id=t.id;
    result:=public.schooltap_vehicle_gps(p_hash,'start',p_trip,p_direction);
    if result->>'status' is distinct from 'ok' then raise exception using errcode='ST001'; end if;
  exception when sqlstate 'ST001' then
    return result;
  end;
  return result;
end $$;
revoke all on function public.schooltap_vehicle_trip_control(text,text,uuid,text,text) from public,anon,authenticated;
grant execute on function public.schooltap_vehicle_trip_control(text,text,uuid,text,text) to service_role;
