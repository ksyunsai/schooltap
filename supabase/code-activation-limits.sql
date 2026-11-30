-- Shared by HQ director and synthetic pilot enrollment. Install before either
-- activation function. All fingerprints come from the server; no clear codes,
-- addresses, credentials, or student identifiers are retained here.
begin;
create schema schooltap_code_limit_private;
revoke all on schema schooltap_code_limit_private from public, anon, authenticated;
grant usage on schema schooltap_code_limit_private to service_role;

create table schooltap_code_limit_private.failures (
  lane text not null check (lane in ('hq','pilot')),
  device_hash text not null,
  fingerprint text not null,
  address_hash text not null,
  device_charged_at timestamptz not null,
  address_charged_at timestamptz not null,
  global_charged_at timestamptz not null,
  primary key(lane,device_hash,fingerprint)
);
alter table schooltap_code_limit_private.failures enable row level security;
revoke all on schooltap_code_limit_private.failures from public, anon, authenticated, service_role;
grant select,insert,update,delete on schooltap_code_limit_private.failures to service_role;

-- The per-lane lock covers check, credential validation and any failure charge
-- in one transaction. Two simultaneous submissions cannot share the last slot.
-- Block new guesses before testing credentials; blocked calls do not move expiry.
create function schooltap_code_limit_private.check_code_attempt(
  p_lane text,p_fingerprint text,p_device text,p_address text
) returns integer language plpgsql security invoker set search_path='' as $$
declare
  t timestamptz;
  release_at timestamptz;
  global_window interval;
begin
  if p_lane is null or p_lane not in ('hq','pilot') or coalesce(p_fingerprint,'') !~ '^[a-f0-9]{64}$'
      or coalesce(p_device,'') !~ '^[a-f0-9]{64}$' or coalesce(p_address,'') !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid code limit input' using errcode='22023';
  end if;
  global_window := case p_lane when 'hq' then interval '5 minutes' else interval '10 minutes' end;
  perform pg_advisory_xact_lock(hashtextextended('schooltap-code-limit/'||p_lane,0));
  t := clock_timestamp();
  delete from schooltap_code_limit_private.failures
    where lane=p_lane and device_charged_at<=t-interval '1 minute'
      and address_charged_at<=t-interval '5 minutes' and global_charged_at<=t-global_window;
  select max(expiry) into release_at from (
    select min(device_charged_at)+interval '1 minute' as expiry
    from schooltap_code_limit_private.failures
    where lane=p_lane and device_hash=p_device and device_charged_at>t-interval '1 minute'
    having count(*)>=8
    union all
    select min(address_charged_at)+interval '5 minutes'
    from schooltap_code_limit_private.failures
    where lane=p_lane and address_hash=p_address and address_charged_at>t-interval '5 minutes'
    having count(*)>=20
    union all
    select min(global_charged_at)+global_window
    from schooltap_code_limit_private.failures
    where lane=p_lane and global_charged_at>t-global_window
    having count(*)>=30
  ) limits;
  return coalesce(ceil(extract(epoch from release_at-t))::integer,0);
end $$;

-- Charge only actual rejections, never successful activations or same-device
-- recovery of the response. A device+code retry does not extend its charge.
-- Within the address window, the first source of that pair pays for it.
create function schooltap_code_limit_private.record_code_failure(
  p_lane text,p_fingerprint text,p_device text,p_address text
) returns void language plpgsql security invoker set search_path='' as $$
declare
  t timestamptz:=clock_timestamp();
  global_window interval:=case p_lane when 'hq' then interval '5 minutes' else interval '10 minutes' end;
begin
  insert into schooltap_code_limit_private.failures as f
    (lane,device_hash,fingerprint,address_hash,device_charged_at,address_charged_at,global_charged_at)
    values(p_lane,p_device,p_fingerprint,p_address,t,t,t)
    on conflict(lane,device_hash,fingerprint) do update set
      device_charged_at=case when f.device_charged_at<=t-interval '1 minute' then t else f.device_charged_at end,
      address_hash=case when f.address_charged_at<=t-interval '5 minutes' then p_address else f.address_hash end,
      address_charged_at=case when f.address_charged_at<=t-interval '5 minutes' then t else f.address_charged_at end,
      global_charged_at=case when f.global_charged_at<=t-global_window then t else f.global_charged_at end
    where f.device_charged_at<=t-interval '1 minute' or f.address_charged_at<=t-interval '5 minutes'
      or f.global_charged_at<=t-global_window;
end $$;
revoke all on function schooltap_code_limit_private.check_code_attempt(text,text,text,text),
  schooltap_code_limit_private.record_code_failure(text,text,text,text) from public, anon, authenticated;
grant execute on function schooltap_code_limit_private.check_code_attempt(text,text,text,text),
  schooltap_code_limit_private.record_code_failure(text,text,text,text) to service_role;
commit;
