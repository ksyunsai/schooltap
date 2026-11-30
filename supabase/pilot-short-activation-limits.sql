-- Requires supabase/code-activation-limits.sql. Changes redemption only.
CREATE OR REPLACE FUNCTION public.schooltap_pilot_short_redeem(p_kind text, p_hash text, p_device_hash text, p_credential_hash text, p_token text, p_lang text, p_client_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  invite schooltap_guardian_short_private.invites%rowtype;
  adm schooltap_guardian_admin_private.access_keys%rowtype;
  binding uuid;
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
    select * into adm from schooltap_guardian_admin_private.access_keys where secret_hash=invite.issuer_hash
      and revoked_at is null and expires_at>clock_timestamp() for share;
    exit redeem when not found;

    if p_kind='guardian' then
      binding:=public.schooltap_guardian_enroll(invite.guardian_pair_hash,p_device_hash,p_token,p_lang);
      exit redeem when binding is null;
    elsif p_kind='vehicle' then
      if invite.device_hash is null then
        insert into schooltap_guardian_reader_private.credential(school_id,vehicle_id,secret_hash,expires_at)
          values(adm.school_id,'BUS-01',p_credential_hash,now()+interval '30 days');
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
$function$;
revoke all on function public.schooltap_pilot_short_redeem(text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.schooltap_pilot_short_redeem(text,text,text,text,text,text,text) to service_role;
