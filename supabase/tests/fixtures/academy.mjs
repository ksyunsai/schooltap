export const academyMigrations = [
  'code-activation-limits.sql', 'hq-owner.sql', 'guardian-push.sql', 'guardian-reader.sql',
  'guardian-pilot-admin.sql', 'guardian-pilot-short.sql', 'pilot-short-activation-limits.sql',
  'pilot-reader-secure.sql', 'hq-code-redemption.sql', 'hq-director-operations.sql', 'hq-reader-scan.sql',
];

// The original public tables predate the checked-in migrations. Preserve their actual FK,
// uniqueness, nullability, and privilege boundaries so the test runs as the deployed API role.
export const academyBootstrap = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth;
  create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,is_anonymous boolean,phone text);
  create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
  create table auth.identities(user_id uuid,provider text,identity_data jsonb);
  create table auth.mfa_amr_claims(session_id uuid,authentication_method text);
  create schema extensions;
  grant usage on schema extensions to service_role;
  create function extensions.gen_random_bytes(n integer) returns bytea language sql volatile as $$
    select substring(decode(string_agg(replace(gen_random_uuid()::text,'-',''),''),'hex') from 1 for n)
    from generate_series(1,(n+15)/16)
  $$;
  create table public.schooltap_schools(id text primary key,name_ko text not null,name_en text,
    routes jsonb default '[]',created_at timestamptz default now(),bus_locations jsonb default '{}');
  create table public.schooltap_students(id text primary key,school_id text not null default 'SCH-001'
    references public.schooltap_schools on delete cascade,name_ko text not null,name_en text,
    grade_ko text,grade_en text,stop_ko text,stop_en text,route_id text default 'BUS-01',
    stop_lat double precision,stop_lng double precision,nfc_uid text,invite_code text not null unique,
    keyring_hex text default '#F472B6',avatar_emoji text,active_session jsonb,last_tap_ms bigint default 0,
    updated_at timestamptz default now());
  create unique index idx_students_school_nfc_uid on public.schooltap_students(school_id,nfc_uid)
    where nfc_uid is not null and nfc_uid not like 'UNASSIGNED-%';
  create table public.schooltap_ride_logs(id text primary key,school_id text not null default 'SCH-001'
    references public.schooltap_schools on delete cascade,student_id text not null references public.schooltap_students on delete cascade,
    student_name text,vehicle_id text,vehicle_name_ko text,vehicle_name_en text,event_type text not null,
    eta_minutes int,distance_meters int,auto_gps boolean default false,stop_ko text,stop_en text,phrase_idx int default 0,
    tagged_at_ms bigint not null,created_at timestamptz default now(),stamp_direction text check(stamp_direction in ('PICKUP','DROPOFF')),stamp_day date);
  alter table public.schooltap_schools enable row level security;
  alter table public.schooltap_students enable row level security;
  alter table public.schooltap_ride_logs enable row level security;
`;
