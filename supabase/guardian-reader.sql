-- Install once for the optional vehicle-to-guardian handoff.
-- An operator issues a code for one vehicle using the SQL editor:
-- select * from public.schooltap_issue_reader_push_code('<school id>', '<vehicle id>');
-- Deliver the code privately to the operator of that vehicle. Retain the credential_id
-- for revocation: select public.schooltap_revoke_reader_push_code('<credential id>');

begin;
create schema if not exists schooltap_guardian_reader_private;
revoke all on schema schooltap_guardian_reader_private from public, anon, authenticated;
grant usage on schema schooltap_guardian_reader_private to service_role;

create table schooltap_guardian_reader_private.credential (
  id uuid primary key default gen_random_uuid(),
  school_id text not null references public.schooltap_schools(id) on delete cascade,
  vehicle_id text not null check (length(vehicle_id) between 1 and 100),
  secret_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create table schooltap_guardian_reader_private.receipt (
  school_id text not null references public.schooltap_schools(id) on delete cascade,
  ride_id text not null,
  claim uuid not null,
  lease_until timestamptz not null,
  done boolean not null default false,
  primary key (school_id, ride_id)
);
alter table schooltap_guardian_reader_private.credential enable row level security;
alter table schooltap_guardian_reader_private.receipt enable row level security;
revoke all on all tables in schema schooltap_guardian_reader_private from public, anon, authenticated;
grant select, insert, update on all tables in schema schooltap_guardian_reader_private to service_role;

-- Let the delivery service see only recent physical taps for linked students
-- on a vehicle with an active credential. The base ride table keeps its grants.
create view public.schooltap_guardian_vehicle_rides with (security_barrier = true) as
select r.id, r.school_id, r.student_id, r.vehicle_id, r.event_type, r.tagged_at_ms, r.auto_gps, r.created_at
from public.schooltap_ride_logs r
where r.event_type in ('BOARD', 'ALIGHT')
  and r.created_at between now() - interval '30 minutes' and now() + interval '1 minute'
  and r.id = 'nfc-' || r.student_id || '-' || r.tagged_at_ms::text
  and exists (select 1 from schooltap_guardian_reader_private.credential c
              where c.school_id = r.school_id and c.vehicle_id = r.vehicle_id
                and c.revoked_at is null and c.expires_at > now())
  and exists (select 1 from schooltap_guardian.links l
              where l.school_id = r.school_id and l.student_id = r.student_id);
revoke all on public.schooltap_guardian_vehicle_rides from public, anon, authenticated;
grant select on public.schooltap_guardian_vehicle_rides to service_role;

create function public.schooltap_issue_reader_push_code(p_school_id text, p_vehicle_id text)
returns table (credential_id uuid, reader_code text) language plpgsql security invoker set search_path = '' as $$
declare
  material text := 'stv1_' || encode(extensions.gen_random_bytes(32), 'hex');
begin
  return query
    insert into schooltap_guardian_reader_private.credential (school_id, vehicle_id, secret_hash, expires_at)
    values (p_school_id, p_vehicle_id, encode(sha256(convert_to(material, 'UTF8')), 'hex'), now() + interval '30 days')
    returning id, material;
end;
$$;
create function public.schooltap_revoke_reader_push_code(p_id uuid) returns void language sql
security invoker set search_path = '' as $$
  update schooltap_guardian_reader_private.credential set revoked_at = now() where id = p_id;
$$;

-- Service-only. The browser never supplies a student ID, type, or message text.
create function public.schooltap_reader_push_claim(
  p_hash text, p_school_id text, p_vehicle_id text, p_ride_id text, p_claim uuid
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  owns_claim boolean;
begin
  perform 1 from schooltap_guardian_reader_private.credential
    where secret_hash = p_hash and school_id = p_school_id and vehicle_id = p_vehicle_id
      and revoked_at is null and expires_at > now() for share;
  if not found then return 'denied'; end if;
  if p_ride_id is null then return 'ready'; end if;
  perform 1 from public.schooltap_guardian_vehicle_rides r join public.schooltap_students s
    on s.id = r.student_id and s.school_id = r.school_id
    where r.id = p_ride_id and r.school_id = p_school_id and r.vehicle_id = p_vehicle_id
      and r.event_type in ('BOARD', 'ALIGHT')
      and r.id = 'nfc-' || r.student_id || '-' || r.tagged_at_ms::text
      and r.created_at between now() - interval '10 minutes' and now() + interval '1 minute'
      and r.tagged_at_ms between (extract(epoch from now() - interval '10 minutes') * 1000)::bigint
                             and (extract(epoch from now() + interval '1 minute') * 1000)::bigint;
  if not found then return 'denied'; end if;
  insert into schooltap_guardian_reader_private.receipt as rec (school_id, ride_id, claim, lease_until)
    values (p_school_id, p_ride_id, p_claim, now() + interval '6 minutes')
    on conflict (school_id, ride_id) do update
    set claim = excluded.claim, lease_until = excluded.lease_until
    where not rec.done and rec.lease_until <= now()
    returning true into owns_claim;
  if owns_claim then return 'claimed'; end if;
  if exists (select 1 from schooltap_guardian_reader_private.receipt where school_id = p_school_id
             and ride_id = p_ride_id and done) then return 'done'; end if;
  return 'busy';
end;
$$;
create function public.schooltap_reader_push_finish(p_school_id text, p_ride_id text, p_claim uuid, p_done boolean)
returns void language sql security invoker set search_path = '' as $$
  update schooltap_guardian_reader_private.receipt set done = p_done, lease_until = now() + interval '5 seconds'
  where school_id = p_school_id and ride_id = p_ride_id and claim = p_claim and not done;
$$;

revoke all on function public.schooltap_issue_reader_push_code(text,text), public.schooltap_revoke_reader_push_code(uuid),
  public.schooltap_reader_push_claim(text,text,text,text,uuid), public.schooltap_reader_push_finish(text,text,uuid,boolean)
  from public, anon, authenticated;
grant execute on function public.schooltap_issue_reader_push_code(text,text), public.schooltap_revoke_reader_push_code(uuid),
  public.schooltap_reader_push_claim(text,text,text,text,uuid), public.schooltap_reader_push_finish(text,text,uuid,boolean)
  to service_role;
commit;
