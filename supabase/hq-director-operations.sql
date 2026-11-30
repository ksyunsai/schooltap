-- Apply after hq-code-redemption.sql. The app never supplies a school scope.
begin;

create table schooltap_hq_private.operational_schools (
  school_id uuid primary key references schooltap_hq_private.schools(id),
  public_id text not null unique references public.schooltap_schools(id),
  check(public_id='ST-HQ-' || school_id::text)
);
alter table schooltap_hq_private.operational_schools enable row level security;
revoke all on schooltap_hq_private.operational_schools from public,anon,authenticated,service_role;
grant select,insert on schooltap_hq_private.operational_schools to service_role;

-- Writable projections restrict the operational service to HQ-managed rows.
create view schooltap_hq_private.ops_schools with (security_barrier=true) as
  select id,name_ko from public.schooltap_schools
  where id ~ '^ST-HQ-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' with local check option;
create view schooltap_hq_private.ops_students with (security_barrier=true) as
  select id,school_id,name_ko,stop_ko,route_id,nfc_uid,invite_code,updated_at from public.schooltap_students
  where exists(select 1 from schooltap_hq_private.operational_schools m where m.public_id=public.schooltap_students.school_id)
  with local check option;
create view schooltap_hq_private.ops_rides with (security_barrier=true) as
  select r.id,r.school_id,r.student_id,r.student_name,r.event_type,r.tagged_at_ms
  from public.schooltap_ride_logs r join schooltap_hq_private.operational_schools m on m.public_id=r.school_id;
revoke all on schooltap_hq_private.ops_schools,schooltap_hq_private.ops_students,schooltap_hq_private.ops_rides
  from public,anon,authenticated,service_role;
grant select,insert on schooltap_hq_private.ops_schools to service_role;
grant select,insert,update(nfc_uid,updated_at) on schooltap_hq_private.ops_students to service_role;
grant select on schooltap_hq_private.ops_rides to service_role;
-- The existing guardian pairing / delivery functions verify this composite membership.
grant select(id,school_id) on public.schooltap_students to service_role;
create unique index schooltap_hq_school_tag on public.schooltap_students(school_id,nfc_uid)
  where school_id like 'ST-HQ-%' and nfc_uid is not null;

create function public.schooltap_hq_director_ops(p_hash text,p_action text,p_name text default null,
  p_stop text default null,p_request_id uuid default null,p_student_id text default null,p_uid text default null,
  p_code_hash text default null)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  director schooltap_hq_private.directors%rowtype;
  school_name text;
  scope text;
  student_key text;
  kind_name text;
  new_pair_hash text;
  expiry timestamptz;
  roster jsonb;
  recent jsonb;
begin
  select * into director from schooltap_hq_private.directors d where d.credential_hash=p_hash
    and d.activated_at is not null and d.revoked_at is null for share;
  if not found then return jsonb_build_object('error','denied'); end if;
  if p_action is null or p_action not in ('director_dashboard','director_add_student','director_bind_tag','director_replace_tag',
    'director_guardian_code','director_vehicle_code') then return jsonb_build_object('error','invalid'); end if;
  select name into strict school_name from schooltap_hq_private.schools where id=director.school_id;
  scope:='ST-HQ-'||director.school_id::text;
  -- Claim a previously unused identifier atomically. Never adopt a pre-existing legacy/demo school.
  if not exists(select from schooltap_hq_private.operational_schools where school_id=director.school_id) then
    perform pg_advisory_xact_lock(hashtextextended('hq-provision/'||scope,0));
    if not exists(select from schooltap_hq_private.operational_schools where school_id=director.school_id) then
      if exists(select from schooltap_hq_private.ops_schools s where s.id=scope) then
        return jsonb_build_object('error','conflict');
      end if;
      insert into schooltap_hq_private.ops_schools(id,name_ko) values(scope,school_name);
      insert into schooltap_hq_private.operational_schools(school_id,public_id) values(director.school_id,scope);
    end if;
  end if;

  if p_action='director_dashboard' then
    select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name_ko,'stop',coalesce(s.stop_ko,''),
      'tagged',s.nfc_uid is not null) order by s.name_ko,s.id),'[]'::jsonb) into roster
      from schooltap_hq_private.ops_students s where s.school_id=scope;
    select coalesce(jsonb_agg(jsonb_build_object('student_name',r.student_name,'event_type',r.event_type,
      'tagged_at_ms',r.tagged_at_ms) order by r.tagged_at_ms desc,r.id desc),'[]'::jsonb) into recent
      from (select id,student_name,event_type,tagged_at_ms from schooltap_hq_private.ops_rides
        where school_id=scope and event_type in ('BOARD','ALIGHT') order by tagged_at_ms desc,id desc limit 30) r;
    return jsonb_build_object('label',director.label,'school_name',school_name,'school_id',director.school_id,
      'vehicle_school_id',scope,'students',roster,'rides',recent);
  end if;

  if p_action='director_add_student' then
    if p_request_id is null or p_name is null or p_stop is null or char_length(btrim(p_name)) not between 1 and 60
      or char_length(btrim(p_stop))>80 or p_name ~ '[[:cntrl:]]' or p_stop ~ '[[:cntrl:]]' then
      return jsonb_build_object('error','invalid');
    end if;
    student_key:='STU-' || (left(encode(sha256(convert_to(scope||'/'||p_request_id::text,'UTF8')),'hex'),32)::uuid)::text;
    perform pg_advisory_xact_lock(hashtextextended('hq-add/'||student_key,0));
    if exists(select from schooltap_hq_private.ops_students s where s.school_id=scope and s.id=student_key) then
      if not exists(select from schooltap_hq_private.ops_students s where s.school_id=scope and s.id=student_key
        and s.name_ko=btrim(p_name) and coalesce(s.stop_ko,'')=btrim(p_stop)) then return jsonb_build_object('error','conflict'); end if;
    else
      insert into schooltap_hq_private.ops_students(id,school_id,name_ko,stop_ko,route_id,invite_code)
        values(student_key,scope,btrim(p_name),nullif(btrim(p_stop),''),'BUS-01',gen_random_uuid()::text);
    end if;
    return jsonb_build_object('id',student_key);
  end if;

  if p_action in ('director_bind_tag','director_replace_tag','director_guardian_code') and not exists(
    select from schooltap_hq_private.ops_students s where s.school_id=scope and s.id=p_student_id) then
    return jsonb_build_object('error','not_found');
  end if;
  if p_action in ('director_bind_tag','director_replace_tag') then
    if p_uid is null or p_uid !~ '^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$' then return jsonb_build_object('error','invalid'); end if;
    begin
      update schooltap_hq_private.ops_students s set nfc_uid=p_uid,updated_at=clock_timestamp()
        where s.id=p_student_id and s.school_id=scope
          and (s.nfc_uid is null or s.nfc_uid=p_uid or p_action='director_replace_tag');
      if not found then return jsonb_build_object('error','conflict'); end if;
    exception when unique_violation then return jsonb_build_object('error','conflict');
    end;
    return jsonb_build_object('id',p_student_id);
  end if;

  if p_code_hash is null or p_code_hash !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error','invalid'); end if;
  kind_name:=case p_action when 'director_guardian_code' then 'guardian' else 'vehicle' end;
  perform pg_advisory_xact_lock(hashtextextended('hq-invite/'||scope||'/'||kind_name||'/'||coalesce(p_student_id,'BUS-01'),0));
  expiry:=clock_timestamp()+interval '10 minutes';
  begin
    delete from schooltap_guardian_short_private.invites where expires_at < clock_timestamp()-interval '1 day';
    if kind_name='guardian' then
      new_pair_hash:=encode(sha256(convert_to(public.schooltap_guardian_issue_code(scope,p_student_id),'UTF8')),'hex');
    end if;
    -- An issued replacement invalidates only outstanding codes for this school and target.
    update schooltap_guardian_short_private.invites i set expires_at=clock_timestamp()
      where i.kind=kind_name and i.expires_at>clock_timestamp() and i.device_hash is null
      and exists(select from schooltap_hq_private.directors d where d.id=i.director_id and d.school_id=director.school_id)
      and ((kind_name='vehicle' and i.hq_vehicle_id='BUS-01') or (kind_name='guardian' and exists(
        select from schooltap_guardian.pairs p where p.code_hash=i.guardian_pair_hash and p.school_id=scope and p.student_id=p_student_id)));
    insert into schooltap_guardian_short_private.invites(code_hash,kind,director_id,expires_at,guardian_pair_hash,hq_vehicle_id)
      values(p_code_hash,kind_name,director.id,expiry,new_pair_hash,case when kind_name='vehicle' then 'BUS-01' end);
  exception when unique_violation then return jsonb_build_object('error','collision');
  end;
  return jsonb_build_object('expires_at',expiry);
end;
$$;
revoke all on function public.schooltap_hq_director_ops(text,text,text,text,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.schooltap_hq_director_ops(text,text,text,text,uuid,text,text,text) to service_role;
commit;
