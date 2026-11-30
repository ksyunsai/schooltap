-- HQ data is isolated from anonymous demo tables. Only trusted project operators
-- may provision an existing, verified auth.users.id into owners via SQL.
begin;
create schema schooltap_hq_private;
revoke all on schema schooltap_hq_private from public, anon, authenticated;
grant usage on schema schooltap_hq_private to service_role;

create table schooltap_hq_private.owners (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
-- claimed_by is intentionally not a cascading FK. Deleting an Auth user or an owner
-- does not make the original approval reusable by another account with the same email.
create table schooltap_hq_private.owner_approvals (
  email text primary key check (email=lower(btrim(email)) and char_length(email) between 3 and 254),
  created_at timestamptz not null default now(),
  claimed_by uuid unique,
  claimed_at timestamptz,
  check ((claimed_by is null) = (claimed_at is null))
);
create table schooltap_hq_private.schools (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  created_at timestamptz not null default now()
);
create unique index schooltap_hq_schools_name on schooltap_hq_private.schools(lower(name));
create table schooltap_hq_private.directors (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references schooltap_hq_private.schools(id),
  label text not null check (char_length(btrim(label)) between 1 and 40),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  activated_at timestamptz,
  revoked_at timestamptz,
  device_hash text check (device_hash ~ '^[a-f0-9]{64}$'),
  credential_hash text unique check (credential_hash ~ '^[a-f0-9]{64}$'),
  check ((activated_at is null) = (device_hash is null)),
  check ((activated_at is null) = (credential_hash is null))
);
create index schooltap_hq_directors_school on schooltap_hq_private.directors(school_id,lower(label));
-- Keep a short cooldown before recycling a four-character code. All permanent
-- activity is keyed by director UUID; no issued code or device token is logged.
create table schooltap_hq_private.codes (
  code_hash text primary key check (code_hash ~ '^[a-f0-9]{64}$'),
  director_id uuid not null unique references schooltap_hq_private.directors(id),
  retain_until timestamptz not null
);
create index schooltap_hq_codes_expiry on schooltap_hq_private.codes(retain_until);
create table schooltap_hq_private.attempts (
  bucket text not null, window_id bigint not null, used integer not null,
  primary key(bucket,window_id)
);
create table schooltap_hq_private.audit (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid,
  school_id uuid not null references schooltap_hq_private.schools(id),
  director_id uuid references schooltap_hq_private.directors(id),
  event text not null check (event in ('school_created','issued','replaced','activated','revoked')),
  created_at timestamptz not null default now()
);
alter table schooltap_hq_private.owners enable row level security;
alter table schooltap_hq_private.owner_approvals enable row level security;
alter table schooltap_hq_private.schools enable row level security;
alter table schooltap_hq_private.directors enable row level security;
alter table schooltap_hq_private.codes enable row level security;
alter table schooltap_hq_private.attempts enable row level security;
alter table schooltap_hq_private.audit enable row level security;
revoke all on all tables in schema schooltap_hq_private from public, anon, authenticated, service_role;
grant select, insert on schooltap_hq_private.schools to service_role;
grant select, insert, update(activated_at,revoked_at,device_hash,credential_hash) on schooltap_hq_private.directors to service_role;
grant select, insert, delete on schooltap_hq_private.codes to service_role;
grant select, insert, update, delete on schooltap_hq_private.attempts to service_role;
grant insert on schooltap_hq_private.audit to service_role;

-- No grant on auth.sessions or owner registry is needed by the API role.
-- This non-exposed boolean-only check receives IDs extracted from a verified JWT.
-- A preapproved address may be claimed once, after a verified email-link/OTP session.
create function schooltap_hq_private.owner_allowed(p_user uuid,p_session uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare address text;
begin
  select lower(btrim(u.email)) into address from auth.sessions s join auth.users u on u.id=s.user_id
    where u.id=p_user and s.id=p_session and u.email_confirmed_at is not null
      and not coalesce(u.is_anonymous,false) and (s.not_after is null or s.not_after>now());
  if not found or address is null then return false; end if;
  if exists(select from schooltap_hq_private.owners where user_id=p_user) then return true; end if;
  if not exists(select from auth.identities i join auth.users u on u.id=i.user_id
      join auth.mfa_amr_claims amr on amr.session_id=p_session
      where i.user_id=p_user and i.provider='email' and lower(i.identity_data->>'email')=address
        and (amr.authentication_method='magiclink'
          or (amr.authentication_method='otp' and coalesce(u.phone,'')=''))) then return false; end if;
  update schooltap_hq_private.owner_approvals set claimed_by=p_user,claimed_at=clock_timestamp()
    where email=address and claimed_by is null;
  if found then
    insert into schooltap_hq_private.owners(user_id) values(p_user) on conflict(user_id) do nothing;
    return true;
  end if;
  return exists(select from schooltap_hq_private.owners where user_id=p_user);
end $$;
create function schooltap_hq_private.take_attempt(p_bucket text,p_limit integer)
returns boolean language plpgsql security invoker set search_path='' as $$
declare slot bigint:=floor(extract(epoch from clock_timestamp()) / 300);
begin
  insert into schooltap_hq_private.attempts as a (bucket,window_id,used) values (p_bucket,slot,1)
    on conflict(bucket,window_id) do update set used=a.used+1 where a.used<p_limit;
  return found;
end $$;

create function public.schooltap_hq_owner(p_user uuid,p_session uuid,p_action text,
  p_school uuid default null,p_director uuid default null,p_text text default null,p_code_hash text default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  school schooltap_hq_private.schools%rowtype;
  director schooltap_hq_private.directors%rowtype;
  replaced_id uuid;
  display_text text:=btrim(p_text);
  t timestamptz:=clock_timestamp();
begin
  if not schooltap_hq_private.owner_allowed(p_user,p_session) then
    return jsonb_build_object('error','denied');
  end if;
  if p_action='list' then
    return jsonb_build_object(
      'schools',coalesce((select jsonb_agg(to_jsonb(s) order by s.created_at desc,s.id) from schooltap_hq_private.schools s),'[]'::jsonb),
      'directors',coalesce((select jsonb_agg(jsonb_build_object(
        'id',d.id,'school_id',d.school_id,'label',d.label,'created_at',d.created_at,'expires_at',d.expires_at,
        'activated_at',d.activated_at,'revoked_at',d.revoked_at,'status',
        case when d.revoked_at is not null then 'revoked' when d.activated_at is not null then 'active'
          when d.expires_at<=t then 'expired' else 'pending' end) order by d.created_at desc,d.id)
        from schooltap_hq_private.directors d),'[]'::jsonb));
  elsif p_action='create_school' then
    if coalesce(char_length(display_text),0) not between 1 and 60 or display_text ~ '[[:cntrl:]]' then
      return jsonb_build_object('error','invalid');
    end if;
    insert into schooltap_hq_private.schools(name) values(display_text)
      on conflict do nothing returning * into school;
    if not found then return jsonb_build_object('error','conflict'); end if;
    insert into schooltap_hq_private.audit(actor_user_id,school_id,event) values(p_user,school.id,'school_created');
    return jsonb_build_object('school',to_jsonb(school));
  elsif p_action='issue_admin' then
    if coalesce(p_code_hash,'') !~ '^[a-f0-9]{64}$' or coalesce(char_length(display_text),0) not between 1 and 40
        or display_text ~ '[[:cntrl:]]' then return jsonb_build_object('error','invalid'); end if;
    -- Serialize issuance for this school, including reissue of an unused invitation.
    perform pg_advisory_xact_lock(hashtextextended('schooltap-hq/issue/'||p_school::text, 0));
    select * into school from schooltap_hq_private.schools where id=p_school;
    if not found then return jsonb_build_object('error','invalid'); end if;
    delete from schooltap_hq_private.codes where retain_until<=t;
    if exists(select from schooltap_hq_private.directors d where d.school_id=p_school and lower(d.label)=lower(display_text)
        and d.activated_at is not null and d.revoked_at is null) then return jsonb_build_object('error','conflict'); end if;
    -- A conflicting rolling claim rolls back this block, including revocation of previous invitations.
    begin
      for replaced_id in update schooltap_hq_private.directors d set revoked_at=t
        where d.school_id=p_school and lower(d.label)=lower(display_text) and d.revoked_at is null
          and d.activated_at is null and d.expires_at>t returning d.id loop
        insert into schooltap_hq_private.audit(actor_user_id,school_id,director_id,event) values(p_user,p_school,replaced_id,'replaced');
      end loop;
      -- Activation may have raced the preceding check and locked a pending row first.
      if exists(select from schooltap_hq_private.directors d where d.school_id=p_school and lower(d.label)=lower(display_text)
          and d.activated_at is not null and d.revoked_at is null) then return jsonb_build_object('error','conflict'); end if;
      insert into schooltap_hq_private.directors(school_id,label,created_at,expires_at)
        values(p_school,display_text,t,t+interval '10 minutes') returning * into director;
      insert into schooltap_hq_private.codes(code_hash,director_id,retain_until)
        values(p_code_hash,director.id,t+interval '1 day');
    exception when unique_violation then return jsonb_build_object('error','collision');
    end;
    insert into schooltap_hq_private.audit(actor_user_id,school_id,director_id,event) values(p_user,p_school,director.id,'issued');
    return jsonb_build_object('id',director.id,'expires_at',director.expires_at);
  elsif p_action='revoke' then
    select * into director from schooltap_hq_private.directors where id=p_director for update;
    if not found then return jsonb_build_object('error','invalid'); end if;
    if coalesce(p_text,'') not in ('pending','active') then return jsonb_build_object('error','invalid'); end if;
    if director.revoked_at is null and
        (p_text='pending' and (director.activated_at is not null or director.expires_at<=clock_timestamp())
        or p_text='active' and director.activated_at is null) then return jsonb_build_object('error','conflict'); end if;
    if director.revoked_at is null then
      update schooltap_hq_private.directors set revoked_at=t where id=director.id;
      insert into schooltap_hq_private.audit(actor_user_id,school_id,director_id,event) values(p_user,director.school_id,director.id,'revoked');
    end if;
    return jsonb_build_object('ok',true);
  end if;
  return jsonb_build_object('error','invalid');
end $$;

create function public.schooltap_hq_activate(p_hash text,p_device text,p_material text,p_address text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  director schooltap_hq_private.directors%rowtype;
  credential text;
  credential_hash_value text;
  school_name text;
  t timestamptz;
begin
  if coalesce(p_hash,'') !~ '^[a-f0-9]{64}$' or coalesce(p_device,'') !~ '^[a-f0-9]{64}$'
      or coalesce(p_material,'') !~ '^[a-f0-9]{64}$' or coalesce(p_address,'') !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('error','invalid');
  end if;
  delete from schooltap_hq_private.attempts where window_id < floor(extract(epoch from clock_timestamp()) / 300) - 1;
  if not schooltap_hq_private.take_attempt(p_address,5) then return jsonb_build_object('error','rate_limited'); end if;
  if not schooltap_hq_private.take_attempt('global',30) then return jsonb_build_object('error','rate_limited'); end if;
  select d.* into director from schooltap_hq_private.directors d
    join schooltap_hq_private.codes c on c.director_id=d.id where c.code_hash=p_hash for update of d;
  t:=clock_timestamp();
  if not found or director.revoked_at is not null or director.expires_at<=t
      or (director.device_hash is not null and director.device_hash<>p_device) then
    return jsonb_build_object('error','denied');
  end if;
  -- A token can be regenerated for a lost HTTP response only by the same device within
  -- the original claim window. A later reuse of a short code produces a new grant ID and token.
  credential:='sth1_'||encode(sha256(convert_to(director.id::text||'/'||p_material,'UTF8')),'hex');
  credential_hash_value:=encode(sha256(convert_to(credential,'UTF8')),'hex');
  if director.activated_at is null then
    update schooltap_hq_private.directors set activated_at=t,device_hash=p_device,credential_hash=credential_hash_value
      where id=director.id;
    insert into schooltap_hq_private.audit(school_id,director_id,event) values(director.school_id,director.id,'activated');
  elsif director.credential_hash<>credential_hash_value then return jsonb_build_object('error','denied');
  end if;
  select name into strict school_name from schooltap_hq_private.schools where id=director.school_id;
  return jsonb_build_object('credential',credential,'school_id',director.school_id,'school_name',school_name,'label',director.label);
end $$;

create function public.schooltap_hq_director_status(p_hash text)
returns jsonb language sql stable security invoker set search_path='' as $$
  select coalesce((select jsonb_build_object('school_id',s.id,'school_name',s.name,'label',d.label)
    from schooltap_hq_private.directors d join schooltap_hq_private.schools s on s.id=d.school_id
    where d.credential_hash=p_hash and d.activated_at is not null and d.revoked_at is null),jsonb_build_object('error','denied'))
$$;
revoke all on function schooltap_hq_private.owner_allowed(uuid,uuid),
  schooltap_hq_private.take_attempt(text,integer),public.schooltap_hq_owner(uuid,uuid,text,uuid,uuid,text,text),
  public.schooltap_hq_activate(text,text,text,text),public.schooltap_hq_director_status(text)
  from public,anon,authenticated;
grant execute on function schooltap_hq_private.owner_allowed(uuid,uuid),
  schooltap_hq_private.take_attempt(text,integer),public.schooltap_hq_owner(uuid,uuid,text,uuid,uuid,text,text),
  public.schooltap_hq_activate(text,text,text,text),public.schooltap_hq_director_status(text) to service_role;
commit;
