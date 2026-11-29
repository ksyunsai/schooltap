-- Human-readable connection codes for the isolated synthetic SchoolTap pilot.
-- The edge supplies keyed code digests. Admin credentials are wrapped at the edge.
begin;
create schema schooltap_guardian_short_private;
revoke all on schema schooltap_guardian_short_private from public,anon,authenticated;
grant usage on schema schooltap_guardian_short_private to service_role;

create table schooltap_guardian_short_private.invites (
  code_hash text primary key check(code_hash ~ '^[0-9a-f]{64}$'),
  kind text not null check(kind in ('admin','guardian','vehicle')),
  issuer_hash text not null references schooltap_guardian_admin_private.access_keys(secret_hash) on delete cascade,
  expires_at timestamptz not null,
  device_hash text check(device_hash ~ '^[0-9a-f]{64}$'),
  guardian_pair_hash text references schooltap_guardian.pairs(code_hash) on delete cascade,
  reader_hash text references schooltap_guardian_reader_private.credential(secret_hash) on delete cascade,
  admin_wrap text,
  check ((kind='guardian')=(guardian_pair_hash is not null)),
  check ((kind='admin')=(admin_wrap is not null)),
  check (reader_hash is null or kind='vehicle')
);
create index pilot_short_invite_expiry on schooltap_guardian_short_private.invites(expires_at);
create index pilot_short_invite_issuer on schooltap_guardian_short_private.invites(issuer_hash);
create table schooltap_guardian_short_private.attempts (
  bucket text primary key,
  slot timestamptz not null,
  n integer not null check(n>0)
);
alter table schooltap_guardian_short_private.invites enable row level security;
alter table schooltap_guardian_short_private.attempts enable row level security;
revoke all on all tables in schema schooltap_guardian_short_private from public,anon,authenticated,service_role;
grant select,insert,update,delete on all tables in schema schooltap_guardian_short_private to service_role;

create function schooltap_guardian_short_private.allow_attempt(p_bucket text,p_cap integer) returns boolean
language sql volatile security invoker set search_path='' as $$
  with spent as (
    insert into schooltap_guardian_short_private.attempts as a (bucket,slot,n)
    values(p_bucket,date_bin(interval '10 minutes',clock_timestamp(),timestamptz '2000-01-01 00:00:00+00'),1)
    on conflict(bucket) do update set slot=excluded.slot,
      n=case when a.slot=excluded.slot then a.n+1 else 1 end
    where a.slot<>excluded.slot or a.n<p_cap
    returning 1
  ) select exists(select 1 from spent);
$$;
revoke all on function schooltap_guardian_short_private.allow_attempt(text,integer) from public,anon,authenticated;
grant execute on function schooltap_guardian_short_private.allow_attempt(text,integer) to service_role;

create function public.schooltap_pilot_short_issue(p_kind text,p_hash text,p_admin_hash text,p_admin_wrap text)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  adm schooltap_guardian_admin_private.access_keys%rowtype;
  guardian_hash text;
  expires timestamptz;
  issued text;
  day_utc date := (now() at time zone 'UTC')::date;
begin
  if p_kind is null or p_kind not in ('guardian','vehicle','admin')
    or coalesce(p_hash,'') !~ '^[0-9a-f]{64}$' or coalesce(p_admin_hash,'') !~ '^[0-9a-f]{64}$'
    or (p_kind='admin' and coalesce(p_admin_wrap,'') !~ '^[A-Za-z0-9_-]{100,240}$')
    or (p_kind<>'admin' and p_admin_wrap is not null) then
    return jsonb_build_object('error','invalid');
  end if;
  select * into adm from schooltap_guardian_admin_private.access_keys where secret_hash=p_admin_hash
    and revoked_at is null and expires_at>clock_timestamp() for update;
  if not found then return jsonb_build_object('error','denied'); end if;
  if adm.last_issue_at>now()-interval '10 seconds' or (adm.issue_date=day_utc and adm.issued_today>=12)
    then return jsonb_build_object('error','rate_limited'); end if;
  -- Avoid wasting an issuance on the rare short-code collision.
  if exists(select 1 from schooltap_guardian_short_private.invites where code_hash=p_hash) then
    return jsonb_build_object('error','collision'); end if;
  expires:=least(adm.expires_at,clock_timestamp()+interval '60 minutes');
  if p_kind='guardian' then
    issued:=public.schooltap_guardian_issue_code(adm.school_id,adm.student_id);
    guardian_hash:=encode(sha256(convert_to(issued,'UTF8')),'hex');
  end if;
  delete from schooltap_guardian_short_private.invites where expires_at<clock_timestamp()-interval '1 day';
  delete from schooltap_guardian_short_private.attempts where slot<clock_timestamp()-interval '1 day';
  insert into schooltap_guardian_short_private.invites(code_hash,kind,issuer_hash,expires_at,admin_wrap,guardian_pair_hash)
    values(p_hash,p_kind,p_admin_hash,expires,p_admin_wrap,guardian_hash);
  update schooltap_guardian_admin_private.access_keys set last_issue_at=now(),issue_date=day_utc,
    issued_today=case when issue_date=day_utc then issued_today+1 else 1 end where secret_hash=p_admin_hash;
  return jsonb_build_object('ok',true,'expires_at',expires);
exception when unique_violation then return jsonb_build_object('error','collision');
end;
$$;

create function public.schooltap_pilot_short_redeem(p_kind text,p_hash text,p_device_hash text,p_credential_hash text,
  p_token text,p_lang text,p_client_hash text)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  invite schooltap_guardian_short_private.invites%rowtype;
  adm schooltap_guardian_admin_private.access_keys%rowtype;
  binding uuid;
begin
  if p_kind is null or p_kind not in ('guardian','vehicle','admin') or coalesce(p_hash,'') !~ '^[0-9a-f]{64}$'
    or coalesce(p_device_hash,'') !~ '^[0-9a-f]{64}$' or coalesce(p_client_hash,'') !~ '^[0-9a-f]{64}$'
    or (p_kind='vehicle' and coalesce(p_credential_hash,'') !~ '^[0-9a-f]{64}$')
    or (p_kind<>'vehicle' and p_credential_hash is not null)
    or (p_kind='guardian' and (p_token is null or octet_length(p_token) not between 16 and 4096 or coalesce(p_lang,'') not in ('ko','en')))
    or (p_kind<>'guardian' and (p_token is not null or p_lang is not null)) then
    return jsonb_build_object('error','invalid');
  end if;
  if not schooltap_guardian_short_private.allow_attempt('all',160) then return jsonb_build_object('error','rate_limited'); end if;
  if not schooltap_guardian_short_private.allow_attempt(p_client_hash,12) then return jsonb_build_object('error','rate_limited'); end if;
  select * into invite from schooltap_guardian_short_private.invites where code_hash=p_hash and kind=p_kind
    and expires_at>clock_timestamp() for update;
  if not found or (invite.device_hash is not null and invite.device_hash<>p_device_hash) then return jsonb_build_object('error','denied'); end if;
  select * into adm from schooltap_guardian_admin_private.access_keys where secret_hash=invite.issuer_hash
    and revoked_at is null and expires_at>clock_timestamp() for share;
  if not found then return jsonb_build_object('error','denied'); end if;

  if p_kind='guardian' then
    binding:=public.schooltap_guardian_enroll(invite.guardian_pair_hash,p_device_hash,p_token,p_lang);
    if binding is null then return jsonb_build_object('error','denied'); end if;
  elsif p_kind='vehicle' then
    if invite.device_hash is null then
      insert into schooltap_guardian_reader_private.credential(school_id,vehicle_id,secret_hash,expires_at)
        values(adm.school_id,'BUS-01',p_credential_hash,now()+interval '30 days');
    elsif invite.reader_hash is distinct from p_credential_hash or not exists(
      select 1 from schooltap_guardian_reader_private.credential where secret_hash=p_credential_hash
        and revoked_at is null and expires_at>clock_timestamp()) then return jsonb_build_object('error','denied'); end if;
  end if;
  if invite.device_hash is null then
    update schooltap_guardian_short_private.invites set device_hash=p_device_hash,
      reader_hash=case when p_kind='vehicle' then p_credential_hash end where code_hash=p_hash;
  end if;
  return case p_kind when 'guardian' then jsonb_build_object('ok',true,'binding_id',binding)
    when 'admin' then jsonb_build_object('ok',true,'admin_wrap',invite.admin_wrap)
    else jsonb_build_object('ok',true) end;
exception when unique_violation then return jsonb_build_object('error','conflict');
end;
$$;
revoke all on function public.schooltap_pilot_short_issue(text,text,text,text),
  public.schooltap_pilot_short_redeem(text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.schooltap_pilot_short_issue(text,text,text,text),
  public.schooltap_pilot_short_redeem(text,text,text,text,text,text,text) to service_role;
commit;
