CREATE OR REPLACE FUNCTION public.schooltap_pilot_short_issue(p_kind text, p_hash text, p_admin_hash text, p_admin_wrap text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
  expires:=least(adm.expires_at,clock_timestamp()+interval '10 minutes');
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
$function$;

CREATE OR REPLACE FUNCTION public.schooltap_pilot_short_redeem(p_kind text, p_hash text, p_device_hash text, p_credential_hash text, p_token text, p_lang text, p_client_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
  -- Reserve a per-address attempt first so a throttled address does not consume the shared budget.
  if not schooltap_guardian_short_private.allow_attempt(p_client_hash,5) then return jsonb_build_object('error','rate_limited'); end if;
  if not schooltap_guardian_short_private.allow_attempt('all',30) then return jsonb_build_object('error','rate_limited'); end if;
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
  -- A successful activation (including same-device retries) returns the two reserved attempts.
  -- Both bucket rows are already locked in this transaction. Keep the caps for failed guesses.
  delete from schooltap_guardian_short_private.attempts where bucket in (p_client_hash,'all') and n=1;
  update schooltap_guardian_short_private.attempts set n=n-1 where bucket in (p_client_hash,'all') and n>1;
  return case p_kind when 'guardian' then jsonb_build_object('ok',true,'binding_id',binding)
    when 'admin' then jsonb_build_object('ok',true,'admin_wrap',invite.admin_wrap)
    else jsonb_build_object('ok',true) end;
exception when unique_violation then return jsonb_build_object('error','conflict');
end;
$function$;
