-- An authenticated reader inserts its request receipt in the same transaction as the ride and boarding state.
create schema schooltap_overdue_private;
revoke all on schema schooltap_overdue_private from public,anon,authenticated;
grant usage on schema schooltap_overdue_private to service_role;

create index if not exists schooltap_overdue_board_time on public.schooltap_ride_logs(tagged_at_ms) where event_type='BOARD';
create index if not exists schooltap_reader_requests_ride on schooltap_guardian_reader_private.pilot_requests(ride_id,credential_id);
create view schooltap_overdue_private.open_boardings with (security_invoker=true) as
with rides as (
  select id,school_id,student_id,vehicle_id,event_type,tagged_at_ms from schooltap_guardian_reader_private.hq_rides
  union all select id,school_id,student_id,vehicle_id,event_type,tagged_at_ms from schooltap_guardian_reader_private.pilot_rides
), students as (
  select id,school_id,active_session from schooltap_guardian_reader_private.hq_students
  union all select id,school_id,active_session from schooltap_guardian_reader_private.pilot_student
)
select r.id as ride_id,r.school_id,r.student_id,r.tagged_at_ms as boarded_ms
from rides r join students s on (s.school_id,s.id)=(r.school_id,r.student_id)
where r.event_type='BOARD' and s.active_session->>'boardTimeMs'=r.tagged_at_ms::text
  and r.id='nfc-'||r.student_id||'-'||r.tagged_at_ms::text
  and exists (select from schooltap_guardian_reader_private.pilot_requests q
    join schooltap_guardian_reader_private.credential c on c.id=q.credential_id
    where q.ride_id=r.id and (c.school_id,c.vehicle_id)=(r.school_id,r.vehicle_id));

-- Only the scheduler reads this row. The gateway credential is the project's public anon JWT.
create table schooltap_overdue_private.config(
  singleton boolean primary key default true check(singleton), endpoint text not null, anon_jwt text not null,
  enabled_at timestamptz not null default clock_timestamp()
);
create table schooltap_overdue_private.deliveries(
  id uuid primary key default gen_random_uuid(), ride_id text not null references public.schooltap_ride_logs(id) on delete cascade,
  school_id text not null, student_id text not null, device_id uuid not null,
  due_at timestamptz not null, expires_at timestamptz not null, sent_at timestamptz,
  proof_hash text, lease_until timestamptz, claimed boolean not null default false,
  unique(ride_id,device_id),
  foreign key(school_id,student_id,device_id) references schooltap_guardian.links(school_id,student_id,device_id) on delete cascade
);
create index schooltap_overdue_link on schooltap_overdue_private.deliveries(school_id,student_id,device_id);
create index schooltap_overdue_pending on schooltap_overdue_private.deliveries(due_at) where sent_at is null;
create index schooltap_overdue_expiry on schooltap_overdue_private.deliveries(expires_at);
alter table schooltap_overdue_private.config enable row level security;
alter table schooltap_overdue_private.deliveries enable row level security;
revoke all on all tables in schema schooltap_overdue_private from public,anon,authenticated,service_role;
grant select on schooltap_overdue_private.open_boardings,schooltap_overdue_private.deliveries to service_role;
grant update(proof_hash,lease_until,claimed,sent_at) on schooltap_overdue_private.deliveries to service_role;

-- Reservations issue one-use proofs for specific due notifications, with no student IDs or tokens in HTTP requests.
create function schooltap_overdue_private.reserve() returns table(event_id uuid,proof text)
language plpgsql security invoker set search_path='' as $$
declare checked timestamptz:=clock_timestamp(); ms bigint:=floor(extract(epoch from checked)*1000)::bigint;
begin
  delete from schooltap_overdue_private.deliveries where expires_at<checked-interval '24 hours';
  insert into schooltap_overdue_private.deliveries(ride_id,school_id,student_id,device_id,due_at,expires_at)
    select b.ride_id,b.school_id,b.student_id,l.device_id,to_timestamp((b.boarded_ms+3600000)/1000.0),
      to_timestamp((b.boarded_ms+4500000)/1000.0)
    from schooltap_overdue_private.open_boardings b
    join schooltap_guardian.links l on (l.school_id,l.student_id)=(b.school_id,b.student_id)
    join schooltap_guardian.devices d on d.id=l.device_id and d.token is not null
    cross join schooltap_overdue_private.config cfg
    where b.boarded_ms<=ms-3600000 and b.boarded_ms>ms-4500000
      and to_timestamp((b.boarded_ms+3600000)/1000.0)>=cfg.enabled_at
    on conflict(ride_id,device_id) do nothing;
  return query
    with ready as materialized (
      select j.id,replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','') as nonce
      from schooltap_overdue_private.deliveries j join schooltap_overdue_private.open_boardings b on b.ride_id=j.ride_id
      join schooltap_guardian.devices d on d.id=j.device_id and d.token is not null
      where j.sent_at is null and j.due_at<=checked and j.expires_at>checked and (j.lease_until is null or j.lease_until<=checked)
      order by j.due_at,j.id limit 100 for update of j skip locked
    ), leased as (
      update schooltap_overdue_private.deliveries j set proof_hash=encode(sha256(convert_to(r.nonce,'UTF8')),'hex'),
        lease_until=checked+interval '90 seconds',claimed=false from ready r where j.id=r.id returning j.id
    ) select r.id,r.nonce from ready r join leased l on l.id=r.id;
end $$;

-- Recheck the open boarding, live device link, token and TTL immediately before the FCM call.
create function public.schooltap_overdue_take(p_event uuid,p_hash text) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare job schooltap_overdue_private.deliveries%rowtype; target jsonb;
begin
  update schooltap_overdue_private.deliveries set claimed=true
    where id=p_event and proof_hash=p_hash and not claimed and sent_at is null and lease_until>clock_timestamp()
      and due_at<=clock_timestamp() and expires_at>clock_timestamp() returning * into job;
  if not found then return null; end if;
  select jsonb_build_object('binding_id',d.id,'token',d.token,'lang',d.lang,'child_id',b.student_id,
    'expires_ms',floor(extract(epoch from job.expires_at)*1000)::bigint) into target
  from schooltap_overdue_private.open_boardings b join schooltap_guardian.links l
    on (l.school_id,l.student_id,l.device_id)=(b.school_id,b.student_id,job.device_id)
    join schooltap_guardian.devices d on d.id=l.device_id and d.token is not null
  where (b.ride_id,b.school_id,b.student_id)=(job.ride_id,job.school_id,job.student_id);
  return coalesce(target,jsonb_build_object('skipped',true));
end $$;
create function public.schooltap_overdue_finish(p_event uuid,p_hash text,p_sent boolean) returns boolean
language sql security invoker set search_path='' as $$
  with finished as (
    update schooltap_overdue_private.deliveries set sent_at=case when p_sent then clock_timestamp() end,
      lease_until=clock_timestamp()+interval '10 seconds',proof_hash=null,claimed=false
    where id=p_event and proof_hash=p_hash and claimed and sent_at is null and p_sent is not null returning id
  ) select exists(select from finished);
$$;
revoke all on function schooltap_overdue_private.reserve(),public.schooltap_overdue_take(uuid,text),
 public.schooltap_overdue_finish(uuid,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.schooltap_overdue_take(uuid,text),public.schooltap_overdue_finish(uuid,text,boolean) to service_role;
