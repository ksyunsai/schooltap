-- Upgrade an installed HQ schema. Install code-activation-limits.sql first.
-- Legacy aggregate counters are not convertible to distinct failures. They are
-- no longer read; existing issued codes, grants and credentials stay intact.
begin;
create or replace function public.schooltap_hq_activate(p_hash text,p_device text,p_material text,p_address text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  director schooltap_hq_private.directors%rowtype;
  credential text;
  credential_hash_value text;
  school_name text;
  t timestamptz;
  wait_seconds integer;
begin
  if coalesce(p_hash,'') !~ '^[a-f0-9]{64}$' or coalesce(p_device,'') !~ '^[a-f0-9]{64}$'
      or coalesce(p_material,'') !~ '^[a-f0-9]{64}$' or coalesce(p_address,'') !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('error','invalid');
  end if;
  wait_seconds := schooltap_code_limit_private.check_code_attempt('hq',p_hash,p_device,p_address);
  if wait_seconds>0 then
    return jsonb_build_object('error','rate_limited','retry_after_seconds',wait_seconds);
  end if;
  select d.* into director from schooltap_hq_private.directors d
    join schooltap_hq_private.codes c on c.director_id=d.id where c.code_hash=p_hash for update of d;
  t:=clock_timestamp();
  -- A token can be regenerated for a lost HTTP response only by the same device within
  -- the original claim window. A later reuse of a short code produces a new grant ID and token.
  credential:='sth1_'||encode(sha256(convert_to(director.id::text||'/'||p_material,'UTF8')),'hex');
  credential_hash_value:=encode(sha256(convert_to(credential,'UTF8')),'hex');
  if director.id is null or director.revoked_at is not null or director.expires_at<=t
      or (director.activated_at is not null and
        (director.device_hash is distinct from p_device or director.credential_hash is distinct from credential_hash_value)) then
    perform schooltap_code_limit_private.record_code_failure('hq',p_hash,p_device,p_address);
    return jsonb_build_object('error','denied');
  end if;
  if director.activated_at is null then
    update schooltap_hq_private.directors set activated_at=t,device_hash=p_device,credential_hash=credential_hash_value
      where id=director.id;
    insert into schooltap_hq_private.audit(school_id,director_id,event) values(director.school_id,director.id,'activated');
  end if;
  select name into strict school_name from schooltap_hq_private.schools where id=director.school_id;
  return jsonb_build_object('credential',credential,'school_id',director.school_id,'school_name',school_name,'label',director.label);
end $$;
revoke all on function public.schooltap_hq_activate(text,text,text,text) from public,anon,authenticated;
grant execute on function public.schooltap_hq_activate(text,text,text,text) to service_role;
commit;

