-- Apply once, before deploying the native guardian functions. No public API role can read
-- these tables or invoke these functions. The guardian-device endpoint validates capabilities.
begin;
create schema schooltap_guardian;
revoke all on schema schooltap_guardian from public, anon, authenticated;
grant usage on schema schooltap_guardian to service_role;

create table schooltap_guardian.devices (
  id uuid primary key default gen_random_uuid(),
  secret_hash text unique not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  token text unique check (octet_length(token) between 16 and 4096),
  lang text not null check (lang in ('ko', 'en'))
);
create table schooltap_guardian.pairs (
  code_hash text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  school_id text not null references public.schooltap_schools(id) on delete cascade,
  student_id text not null references public.schooltap_students(id) on delete cascade,
  expires_at timestamptz not null,
  redeemed_at timestamptz,
  device_id uuid references schooltap_guardian.devices(id) on delete set null
);
create table schooltap_guardian.links (
  device_id uuid not null references schooltap_guardian.devices(id) on delete cascade,
  school_id text not null references public.schooltap_schools(id) on delete cascade,
  student_id text not null references public.schooltap_students(id) on delete cascade,
  primary key (school_id, student_id, device_id)
);
create index guardian_links_by_device on schooltap_guardian.links(device_id);
create index guardian_pairs_by_student on schooltap_guardian.pairs(student_id);
create index guardian_pairs_by_device on schooltap_guardian.pairs(device_id);
alter table schooltap_guardian.devices enable row level security;
alter table schooltap_guardian.pairs enable row level security;
alter table schooltap_guardian.links enable row level security;
revoke all on all tables in schema schooltap_guardian from public, anon, authenticated;
grant select, insert, update, delete on all tables in schema schooltap_guardian to service_role;

-- Staff invokes this in a trusted administrative context after verifying the guardian.
-- Send the returned code privately. Never use existing web invite codes here.
create function public.schooltap_guardian_issue_code(p_school_id text, p_student_id text)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  new_code text := rtrim(translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/', '-_'), '=');
begin
  if not exists (select 1 from public.schooltap_students where id = p_student_id and school_id = p_school_id) then
    raise exception using errcode = '22023', message = 'Unknown school and student combination';
  end if;
  insert into schooltap_guardian.pairs(code_hash, school_id, student_id, expires_at)
  values (encode(sha256(convert_to(new_code, 'UTF8')), 'hex'), p_school_id, p_student_id, now() + interval '24 hours');
  return new_code;
end;
$$;

create function public.schooltap_guardian_enroll(
  p_code_hash text, p_secret_hash text, p_token text, p_lang text
) returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  claim schooltap_guardian.pairs%rowtype;
  binding uuid;
begin
  select * into claim from schooltap_guardian.pairs where code_hash = p_code_hash for update;
  if not found or claim.expires_at <= clock_timestamp() then return null; end if;
  if not exists (select 1 from public.schooltap_students where id = claim.student_id and school_id = claim.school_id)
  then return null; end if;
  if claim.redeemed_at is not null then
    -- Same installation may retry a lost HTTP response. A deleted or unlinked
    -- binding must never be resurrected by replaying the old code.
    select d.id into binding from schooltap_guardian.devices d
    join schooltap_guardian.links l on l.device_id = d.id
    where d.id = claim.device_id and d.secret_hash = p_secret_hash
      and l.school_id = claim.school_id and l.student_id = claim.student_id;
    return binding;
  end if;
  insert into schooltap_guardian.devices(secret_hash, token, lang)
  values (p_secret_hash, p_token, p_lang)
  on conflict(secret_hash) do update set token = excluded.token, lang = excluded.lang
  returning id into binding;
  insert into schooltap_guardian.links(device_id, school_id, student_id)
  values(binding, claim.school_id, claim.student_id) on conflict do nothing;
  update schooltap_guardian.pairs set redeemed_at = clock_timestamp(), device_id = binding
  where code_hash = p_code_hash;
  return binding;
end;
$$;

create function public.schooltap_guardian_refresh(p_secret_hash text, p_token text, p_lang text)
returns uuid language sql security invoker set search_path = '' as $$
  update schooltap_guardian.devices set token = p_token, lang = p_lang
  where secret_hash = p_secret_hash returning id;
$$;
create function public.schooltap_guardian_revoke(p_secret_hash text)
returns void language sql security invoker set search_path = '' as $$
  delete from schooltap_guardian.devices where secret_hash = p_secret_hash;
$$;
create function public.schooltap_guardian_push_targets(p_school_id text, p_student_id text)
returns table(binding_id uuid, token text, lang text)
language sql stable security invoker set search_path = '' as $$
  select d.id, d.token, d.lang from schooltap_guardian.links l
  join schooltap_guardian.devices d on d.id = l.device_id
  join public.schooltap_students s on s.id = l.student_id and s.school_id = l.school_id
  where l.school_id = p_school_id and l.student_id = p_student_id and d.token is not null;
$$;
create function public.schooltap_guardian_drop_token(p_device_id uuid, p_token text)
returns void language sql security invoker set search_path = '' as $$
  update schooltap_guardian.devices set token = null where id = p_device_id and token = p_token;
$$;
revoke all on function public.schooltap_guardian_issue_code(text,text),
  public.schooltap_guardian_enroll(text,text,text,text), public.schooltap_guardian_refresh(text,text,text),
  public.schooltap_guardian_revoke(text), public.schooltap_guardian_push_targets(text,text),
  public.schooltap_guardian_drop_token(uuid,text) from public, anon, authenticated;
grant execute on function public.schooltap_guardian_issue_code(text,text),
  public.schooltap_guardian_enroll(text,text,text,text), public.schooltap_guardian_refresh(text,text,text),
  public.schooltap_guardian_revoke(text), public.schooltap_guardian_push_targets(text,text),
  public.schooltap_guardian_drop_token(uuid,text) to service_role;
commit;
