-- Only this academy-scoped projection gains permission for one additional column.
grant update(route_id) on schooltap_hq_private.ops_students to service_role;

-- The installed API continues to authenticate the director and provision their academy.
-- New operations never accept a school ID from the client.
create function public.schooltap_hq_director_fleet(p_hash text,p_action text,p_name text default null,
  p_stop text default null,p_request_id uuid default null,p_student_id text default null,p_uid text default null,
  p_code_hash text default null,p_vehicle_id text default null,p_previous_vehicle text default null)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  director schooltap_hq_private.directors%rowtype;
  scope text;
  vehicle text:=coalesce(p_vehicle_id,'BUS-01');
  student record;
  student_key text;
  existed boolean;
  result jsonb;
  roster jsonb;
  rides jsonb;
  expiry timestamptz;
begin
  if vehicle not in ('BUS-01','BUS-02') or (p_vehicle_id is not null and p_action not in
    ('director_add_student','director_vehicle_code','director_set_vehicle')) then return jsonb_build_object('error','invalid'); end if;
  if p_action='director_set_vehicle' and (p_vehicle_id is null or p_previous_vehicle is null
    or p_previous_vehicle not in ('BUS-01','BUS-02')) then return jsonb_build_object('error','invalid'); end if;
  select * into director from schooltap_hq_private.directors d
    where d.credential_hash=p_hash and d.activated_at is not null and d.revoked_at is null for share;
  if not found then return jsonb_build_object('error','denied'); end if;
  scope:='ST-HQ-'||director.school_id::text;
  if p_action='director_dashboard' or not exists(select from schooltap_hq_private.operational_schools m
    where m.school_id=director.school_id and m.public_id=scope) then
    result:=public.schooltap_hq_director_ops(p_hash,'director_dashboard');
    if result ? 'error' then return result; end if;
  end if;
  if p_action='director_dashboard' then
    select coalesce(jsonb_agg(item||jsonb_build_object('vehicle_id',s.route_id) order by position),'[]'::jsonb) into roster
      from jsonb_array_elements(result->'students') with ordinality as roster_item(item,position)
      join schooltap_hq_private.ops_students s on s.school_id=scope and s.id=item->>'id';
    select coalesce(jsonb_agg(jsonb_build_object('student_name',r.student_name,'event_type',r.event_type,
      'tagged_at_ms',r.tagged_at_ms,'vehicle_id',r.vehicle_id) order by r.tagged_at_ms desc,r.id desc),'[]'::jsonb) into rides
      from (select id,student_name,event_type,tagged_at_ms,vehicle_id from schooltap_guardian_reader_private.hq_rides
        where school_id=scope and event_type in ('BOARD','ALIGHT') order by tagged_at_ms desc,id desc limit 30) r;
    return result||jsonb_build_object('students',roster,'rides',rides);
  end if;
  if p_action='director_add_student' then
    if p_request_id is null then return jsonb_build_object('error','invalid'); end if;
    student_key:='STU-'||(left(encode(sha256(convert_to(scope||'/'||p_request_id::text,'UTF8')),'hex'),32)::uuid)::text;
    perform pg_advisory_xact_lock(hashtextextended('hq-add/'||student_key,0));
    select exists(select from schooltap_hq_private.ops_students s where s.school_id=scope and s.id=student_key) into existed;
    result:=public.schooltap_hq_director_ops(p_hash,p_action,p_name,p_stop,p_request_id);
    if result ? 'error' then return result; end if;
    if not existed and vehicle<>'BUS-01' then
      update schooltap_hq_private.ops_students set route_id=vehicle where id=student_key and school_id=scope;
    end if;
    return result;
  end if;
  if p_action='director_set_vehicle' then
    -- Serialize route changes with GPS observations. The GPS claim checks the current route at delivery.
    perform pg_advisory_xact_lock(hashtextextended('vehicle-gps/'||scope||'/BUS-01',0));
    perform pg_advisory_xact_lock(hashtextextended('vehicle-gps/'||scope||'/BUS-02',0));
    select s.id,s.route_id,s.active_session into student from schooltap_guardian_reader_private.hq_students s
      where s.id=p_student_id and s.school_id=scope for update;
    if not found then return jsonb_build_object('error','not_found'); end if;
    if student.route_id=vehicle then return jsonb_build_object('id',p_student_id,'vehicle_id',vehicle); end if;
    if student.route_id is distinct from p_previous_vehicle then return jsonb_build_object('error','conflict'); end if;
    if student.active_session is not null and student.active_session<>'null'::jsonb then
      return jsonb_build_object('error','on_board');
    end if;
    update schooltap_hq_private.ops_students set route_id=vehicle,updated_at=clock_timestamp()
      where id=p_student_id and school_id=scope;
    return jsonb_build_object('id',p_student_id,'vehicle_id',vehicle);
  end if;
  if p_action='director_vehicle_code' then
    if p_code_hash is null or p_code_hash !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error','invalid'); end if;
    perform pg_advisory_xact_lock(hashtextextended('hq-invite/'||scope||'/vehicle/'||vehicle,0));
    expiry:=clock_timestamp()+interval '10 minutes';
    begin
      -- Expire only outstanding vehicle invites for this academy and this bus.
      update schooltap_guardian_short_private.invites i set expires_at=clock_timestamp()
        where i.kind='vehicle' and i.hq_vehicle_id=vehicle and i.expires_at>clock_timestamp() and i.device_hash is null
          and exists(select from schooltap_hq_private.directors d where d.id=i.director_id and d.school_id=director.school_id);
      insert into schooltap_guardian_short_private.invites(code_hash,kind,director_id,expires_at,hq_vehicle_id)
        values(p_code_hash,'vehicle',director.id,expiry,vehicle);
    exception when unique_violation then return jsonb_build_object('error','collision');
    end;
    return jsonb_build_object('expires_at',expiry,'vehicle_id',vehicle);
  end if;
  return public.schooltap_hq_director_ops(p_hash,p_action,p_name,p_stop,p_request_id,p_student_id,p_uid,p_code_hash);
end $$;
revoke all on function public.schooltap_hq_director_fleet(text,text,text,text,uuid,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.schooltap_hq_director_fleet(text,text,text,text,uuid,text,text,text,text,text) to service_role;
