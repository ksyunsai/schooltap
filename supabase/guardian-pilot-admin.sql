-- Pilot administrator for the synthetic school and rider. The Android APK receives no database key.
begin;
create schema schooltap_guardian_admin_private;
revoke all on schema schooltap_guardian_admin_private from public, anon, authenticated;
grant usage on schema schooltap_guardian_admin_private to service_role;

create table schooltap_guardian_admin_private.access_keys (
  secret_hash text primary key check (secret_hash ~ '^[0-9a-f]{64}$'),
  school_id text not null references public.schooltap_schools(id) on delete cascade
    check (school_id = 'ST-PILOT-D9BA56A6E736'),
  student_id text not null references public.schooltap_students(id) on delete cascade
    check (student_id = 'pilot-child-d9ba56a6e73642838c8d88430172afde'),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_issue_at timestamptz,
  issue_date date,
  issued_today integer not null default 0 check (issued_today >= 0)
);
alter table schooltap_guardian_admin_private.access_keys enable row level security;
revoke all on schooltap_guardian_admin_private.access_keys from public, anon, authenticated, service_role;
grant select on schooltap_guardian_admin_private.access_keys to service_role;
grant update(last_issue_at,issue_date,issued_today) on schooltap_guardian_admin_private.access_keys to service_role;

-- Column grant on this single-row, private view permits first-time UID binding on the test rider.
create view schooltap_guardian_admin_private.test_rider with (security_barrier=true) as
select id, school_id, name_ko, nfc_uid, route_id from public.schooltap_students
where school_id='ST-PILOT-D9BA56A6E736' and id='pilot-child-d9ba56a6e73642838c8d88430172afde'
with cascaded check option;
revoke all on schooltap_guardian_admin_private.test_rider from public,anon,authenticated,service_role;
grant select, update(nfc_uid) on schooltap_guardian_admin_private.test_rider to service_role;

-- Web NFC supplies colon-delimited serials. Enforce uniqueness even for concurrent web/admin writes
-- on this isolated test school. Existing schools and unassigned placeholders are outside the index.
create unique index schooltap_pilot_admin_test_tag on public.schooltap_students
  ((upper(replace(nfc_uid,':','')))) where school_id='ST-PILOT-D9BA56A6E736'
  and upper(replace(nfc_uid,':','')) ~ '^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$';

create function public.schooltap_pilot_admin(p_hash text,p_action text,p_uid text default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  adm schooltap_guardian_admin_private.access_keys%rowtype;
  rider schooltap_guardian_admin_private.test_rider%rowtype;
  issued text;
  expires timestamptz;
  bound text;
  day_utc date := (now() at time zone 'UTC')::date;
begin
  if p_action not in ('status','issue_guardian','issue_vehicle','bind_tag') or p_action is null
     or (p_action='bind_tag' and (p_uid is null or p_uid !~ '^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$'))
     or (p_action<>'bind_tag' and p_uid is not null) then
    return jsonb_build_object('error','invalid');
  end if;
  select * into adm from schooltap_guardian_admin_private.access_keys
    where secret_hash=p_hash and revoked_at is null and expires_at>clock_timestamp() for update;
  if not found then return jsonb_build_object('error','denied'); end if;
  select * into rider from schooltap_guardian_admin_private.test_rider
    where id=adm.student_id and school_id=adm.school_id and route_id='BUS-01';
  if not found then return jsonb_build_object('error','unavailable'); end if;

  if p_action='status' then
    return jsonb_build_object('student_name',rider.name_ko,'route_id',rider.route_id,
      'linked_devices',(select count(*) from schooltap_guardian.links l where
                         l.school_id=adm.school_id and l.student_id=adm.student_id),
      'has_tag',coalesce(trim(rider.nfc_uid),'')<>'' and upper(rider.nfc_uid) not like 'UNASSIGNED-%');
  end if;
  if p_action='bind_tag' then
    select string_agg(substr(p_uid,i,2),':' order by i) into bound from generate_series(1,length(p_uid),2) i;
    begin
      update schooltap_guardian_admin_private.test_rider set nfc_uid=bound
      where id=adm.student_id and school_id=adm.school_id and
        (coalesce(trim(nfc_uid),'')='' or upper(nfc_uid) like 'UNASSIGNED-%' or upper(replace(nfc_uid,':',''))=p_uid);
      if not found then return jsonb_build_object('error','tag_conflict'); end if;
    exception when unique_violation then return jsonb_build_object('error','tag_conflict');
    end;
    return jsonb_build_object('ok',true);
  end if;

  if adm.last_issue_at>now()-interval '10 seconds' or (adm.issue_date=day_utc and adm.issued_today>=12) then
    return jsonb_build_object('error','rate_limited');
  end if;
  if p_action='issue_guardian' then
    issued := public.schooltap_guardian_issue_code(adm.school_id,adm.student_id);
    select expires_at into strict expires from schooltap_guardian.pairs
      where code_hash=encode(sha256(convert_to(issued,'UTF8')),'hex');
  else
    select r.reader_code into strict issued from public.schooltap_issue_reader_push_code(adm.school_id,'BUS-01') r;
    select expires_at into strict expires from schooltap_guardian_reader_private.credential
      where secret_hash=encode(sha256(convert_to(issued,'UTF8')),'hex');
  end if;
  update schooltap_guardian_admin_private.access_keys set last_issue_at=now(),issue_date=day_utc,
    issued_today=case when issue_date=day_utc then issued_today+1 else 1 end where secret_hash=adm.secret_hash;
  return jsonb_build_object('code',issued,'expires_at',expires);
end;
$$;
revoke all on function public.schooltap_pilot_admin(text,text,text) from public,anon,authenticated;
grant execute on function public.schooltap_pilot_admin(text,text,text) to service_role;
commit;
