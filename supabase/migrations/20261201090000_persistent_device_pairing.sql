CREATE OR REPLACE FUNCTION public.schooltap_pilot_short_redeem(p_kind text, p_hash text, p_device_hash text, p_credential_hash text, p_token text, p_lang text, p_client_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  invite schooltap_guardian_short_private.invites%rowtype;
  adm schooltap_guardian_admin_private.access_keys%rowtype;
  binding uuid;
  hq_school text;
  hq_name text;
  hq_reader_hash text;
  hq_credential text;
  fingerprint text;
  retry_seconds integer;
begin
  if p_kind is null or p_kind not in ('guardian','vehicle','admin') or coalesce(p_hash,'') !~ '^[0-9a-f]{64}$'
    or coalesce(p_device_hash,'') !~ '^[0-9a-f]{64}$' or coalesce(p_client_hash,'') !~ '^[0-9a-f]{64}$'
    or (p_kind='vehicle' and coalesce(p_credential_hash,'') !~ '^[0-9a-f]{64}$')
    or (p_kind<>'vehicle' and p_credential_hash is not null)
    or (p_kind='guardian' and (p_token is null or octet_length(p_token) not between 16 and 4096 or coalesce(p_lang,'') not in ('ko','en')))
    or (p_kind<>'guardian' and (p_token is not null or p_lang is not null)) then
    return jsonb_build_object('error','invalid');
  end if;
  fingerprint:=encode(sha256(convert_to(p_kind || '/' || p_hash,'UTF8')),'hex');
  retry_seconds:=schooltap_code_limit_private.check_code_attempt('pilot',fingerprint,p_device_hash,p_client_hash);
  if retry_seconds>0 then
    return jsonb_build_object('error','rate_limited','retry_after_seconds',retry_seconds);
  end if;

  <<redeem>>
  begin
    select * into invite from schooltap_guardian_short_private.invites
      where code_hash=p_hash and kind=p_kind and expires_at>clock_timestamp() for update;
    exit redeem when not found or (invite.device_hash is not null and invite.device_hash<>p_device_hash);
    if invite.director_id is not null then
      -- Authority comes from the issuing director, independent of client parameters.
      select 'ST-HQ-' || d.school_id::text,s.name into hq_school,hq_name
      from schooltap_hq_private.directors d join schooltap_hq_private.schools s on s.id=d.school_id
      where d.id=invite.director_id and d.activated_at is not null and d.revoked_at is null for share of d;
      exit redeem when not found;
      if p_kind='guardian' then
        perform 1 from schooltap_guardian.pairs p
          where p.code_hash=invite.guardian_pair_hash and p.school_id=hq_school;
        exit redeem when not found;
        binding:=public.schooltap_guardian_enroll(invite.guardian_pair_hash,p_device_hash,p_token,p_lang);
        exit redeem when binding is null;
      elsif p_kind='vehicle' then
        -- Distinct issuances have distinct credentials even when a short code is recycled
        -- for the same device after the earlier invitation has been cleaned up.
        hq_credential:='stv1_'||encode(sha256(convert_to(
          'schooltap-hq-reader/v1/'||invite.director_id::text||'/'||extract(epoch from invite.expires_at)::text||'/'||p_credential_hash,'UTF8')),'hex');
        hq_reader_hash:=encode(sha256(convert_to(hq_credential,'UTF8')),'hex');
        if invite.device_hash is null then
          insert into schooltap_guardian_reader_private.credential(school_id,vehicle_id,secret_hash,expires_at)
            values(hq_school,invite.hq_vehicle_id,hq_reader_hash,'infinity'::timestamptz);
        else
          exit redeem when invite.reader_hash is distinct from hq_reader_hash or not exists(
            select 1 from schooltap_guardian_reader_private.credential c
            where c.secret_hash=hq_reader_hash and c.school_id=hq_school and c.vehicle_id=invite.hq_vehicle_id
              and c.revoked_at is null and c.expires_at>clock_timestamp());
        end if;
      else
        exit redeem;
      end if;
      if invite.device_hash is null then
        update schooltap_guardian_short_private.invites set device_hash=p_device_hash,reader_hash=hq_reader_hash
          where code_hash=p_hash;
      end if;
      if p_kind='guardian' then return jsonb_build_object('ok',true,'binding_id',binding); end if;
      return jsonb_build_object('ok',true,'school_id',hq_school,'vehicle_id',invite.hq_vehicle_id,'school_name',hq_name,'credential',hq_credential);
    end if;
    select * into adm from schooltap_guardian_admin_private.access_keys where secret_hash=invite.issuer_hash
      and revoked_at is null and expires_at>clock_timestamp() for share;
    exit redeem when not found;

    if p_kind='guardian' then
      binding:=public.schooltap_guardian_enroll(invite.guardian_pair_hash,p_device_hash,p_token,p_lang);
      exit redeem when binding is null;
    elsif p_kind='vehicle' then
      if invite.device_hash is null then
        insert into schooltap_guardian_reader_private.credential(school_id,vehicle_id,secret_hash,expires_at)
          values(adm.school_id,'BUS-01',p_credential_hash,'infinity'::timestamptz);
      else
        exit redeem when invite.reader_hash is distinct from p_credential_hash or not exists(
          select 1 from schooltap_guardian_reader_private.credential where secret_hash=p_credential_hash
            and revoked_at is null and expires_at>clock_timestamp());
      end if;
    end if;

    if invite.device_hash is null then
      update schooltap_guardian_short_private.invites set device_hash=p_device_hash,
        reader_hash=case when p_kind='vehicle' then p_credential_hash end where code_hash=p_hash;
    end if;
    return case p_kind when 'guardian' then jsonb_build_object('ok',true,'binding_id',binding)
      when 'admin' then jsonb_build_object('ok',true,'admin_wrap',invite.admin_wrap)
      else jsonb_build_object('ok',true) end;
  end redeem;

  perform schooltap_code_limit_private.record_code_failure('pilot',fingerprint,p_device_hash,p_client_hash);
  return jsonb_build_object('error','denied');
exception when unique_violation then return jsonb_build_object('error','conflict');
end;
$function$
;

-- Installed guardian phones can recover their binding without renewing an invitation or an FCM token.
create or replace function public.schooltap_guardian_resume(p_secret_hash text)
returns uuid language sql stable security invoker set search_path = '' as $$
  select id from schooltap_guardian.devices where secret_hash = p_secret_hash;
$$;

-- A long vehicle code is upgraded only when its valid holder actually pairs the intended reader.
create or replace function public.schooltap_vehicle_reader_bind(p_hash text, p_school text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare info jsonb;
begin
  perform 1 from schooltap_guardian_reader_private.credential c
    where c.secret_hash=p_hash and c.revoked_at is null and c.expires_at>clock_timestamp() for update;
  if not found then return jsonb_build_object('status','denied'); end if;
  info := public.schooltap_vehicle_reader_status(p_hash);
  if info->>'status'<>'ok' then return info; end if;
  if p_school is not null and p_school<>info->>'school_id' then
    return jsonb_build_object('status','wrong_school');
  end if;
  update schooltap_guardian_reader_private.credential set expires_at='infinity'
    where secret_hash=p_hash and isfinite(expires_at);
  return info;
end;
$$;

create or replace function public.schooltap_vehicle_reader_disconnect(p_hash text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  update schooltap_guardian_reader_private.credential set revoked_at=clock_timestamp()
    where secret_hash=p_hash and revoked_at is null;
  return jsonb_build_object('status','ok');
end;
$$;

-- A trip's replay receipt needs to live as long as the credential that could replay it.
-- Receipts contain only identifiers. Discard them when either a director or the device revokes access.
grant update(expires_at) on schooltap_gps_private.start_receipts to service_role;
create or replace function schooltap_guardian_reader_private.sync_paired_trip_receipts()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.revoked_at is not null then
    delete from schooltap_gps_private.start_receipts where credential_id=new.id;
  elsif new.expires_at is distinct from old.expires_at then
    update schooltap_gps_private.start_receipts set expires_at=new.expires_at where credential_id=new.id;
  end if;
  return null;
end;
$$;
revoke all on function schooltap_guardian_reader_private.sync_paired_trip_receipts() from public, anon, authenticated;
create trigger schooltap_paired_reader_receipts after update of revoked_at,expires_at
on schooltap_guardian_reader_private.credential for each row execute function schooltap_guardian_reader_private.sync_paired_trip_receipts();

-- Migrate provably redeemed vehicle invitations. Never re-enable an expired or revoked credential.
update schooltap_guardian_reader_private.credential c set expires_at='infinity'
where c.revoked_at is null and isfinite(c.expires_at) and c.expires_at>clock_timestamp()
  and exists (select from schooltap_guardian_short_private.invites i
    where i.kind='vehicle' and i.device_hash is not null and i.reader_hash=c.secret_hash);

revoke all on function public.schooltap_guardian_resume(text), public.schooltap_vehicle_reader_bind(text,text),
  public.schooltap_vehicle_reader_disconnect(text) from public,anon,authenticated;
grant execute on function public.schooltap_guardian_resume(text), public.schooltap_vehicle_reader_bind(text,text),
  public.schooltap_vehicle_reader_disconnect(text) to service_role;
