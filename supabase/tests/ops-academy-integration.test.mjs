import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const digest = value => createHash('sha256').update(value).digest('hex');
const migrations = [
  'code-activation-limits.sql', 'hq-owner.sql', 'guardian-push.sql', 'guardian-reader.sql',
  'guardian-pilot-admin.sql', 'guardian-pilot-short.sql', 'pilot-short-activation-limits.sql',
  'pilot-reader-secure.sql', 'hq-code-redemption.sql', 'hq-director-operations.sql', 'hq-reader-scan.sql',
];

// The original public tables predate the checked-in migrations. Preserve their actual FK,
// uniqueness, nullability, and privilege boundaries so the test runs as the deployed API role.
const bootstrap = `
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

test('real academy director, family enrollment, NFC bus and ride history stay in their academy', async () => {
  const {PGlite} = await import(process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite');
  const db = new PGlite();
  const sql = async (q,args=[]) => (await db.query(q,args)).rows;
  const scalar = async (q,args=[]) => (await sql(q,args))[0].result;
  const login = randomUUID(), session = randomUUID();
  const owner = (action,{school=null,director=null,label=null,code=null}={}) => scalar(
    'select public.schooltap_hq_owner($1,$2,$3,$4,$5,$6,$7) as result',[login,session,action,school,director,label,code && digest(code)]);
  async function connectSchool(schoolName, code) {
    const {school} = await owner('create_school',{label:schoolName});
    const issued = await owner('issue_admin',{school:school.id,label:'Director',code});
    assert.ok(issued.id);
    const {credential} = await scalar('select public.schooltap_hq_activate($1,$2,$3,$4) as result',
      [digest(code),digest(schoolName),digest(randomUUID()),digest('fixture network')]);
    assert.match(credential,/^sth1_[a-f0-9]{64}$/);
    return {id:school.id,director:issued.id,token:digest(credential),operational:'ST-HQ-'+school.id};
  }
  const ops = (auth,action,{name=null,stop=null,request=null,student=null,uid=null,code=null}={}) => scalar(
    'select public.schooltap_hq_director_ops($1,$2,$3,$4,$5,$6,$7,$8) as result',
    [auth.token,action,name,action==='director_add_student'?(stop ?? ''):stop,request,student,uid,code && digest(code)]);
  const redeem = (kind,code,device='guardian',token='fixture-parent-fcm-token') => scalar(
    'select public.schooltap_pilot_short_redeem($1,$2,$3,$4,$5,$6,$7) as result',
    [kind,digest(code),digest(device),kind==='vehicle'?digest('vehicle '+device):null,
      kind==='guardian'?token:null,kind==='guardian'?'ko':null,digest('fixture network')]);
  const scan = (credential,uid,request=randomUUID(),direction='PICKUP') => scalar(
    'select public.schooltap_vehicle_record_scan($1,$2,$3,$4) as result',[digest(credential),uid,request,direction]);

  try {
    await db.exec(bootstrap);
    for(const file of migrations) await db.exec(await readFile(new URL('../'+file,import.meta.url),'utf8'));
    await sql("insert into auth.users values($1,'owner@example.invalid',now(),false,null)",[login]);
    await sql('insert into auth.sessions values($1,$2,null)',[session,login]);
    await sql('insert into schooltap_hq_private.owners(user_id) values($1)',[login]);
    for(const role of ['anon','authenticated']) {
      await db.exec('set role '+role);
      await assert.rejects(ops({token:digest('invalid')},'director_dashboard'),{code:'42501'});
      await assert.rejects(redeem('guardian','A6K9'),{code:'42501'});
      await assert.rejects(scan('unbound','01020304'),{code:'42501'});
      await assert.rejects(sql('select name_ko from public.schooltap_students'),{code:'42501'});
      await db.exec('reset role');
    }
    await db.exec('set role service_role');
    const a = await connectSchool('North Academy','D1A1'), b = await connectSchool('South Academy','D2B2');
    assert.deepEqual((await ops(a,'director_dashboard')).students,[]);
    const request = randomUUID();
    const add = {name:'Jin',stop:'First stop',request};
    const jin = (await ops(a,'director_add_student',add)).id;
    assert.ok(jin);
    assert.equal((await ops(a,'director_add_student',add)).id,jin,'lost reply does not create a duplicate student');
    const min = (await ops(a,'director_add_student',{name:'Min',request:randomUUID()})).id;
    const tai = (await ops(b,'director_add_student',{name:'Tai',request:randomUUID()})).id;
    assert.ok(min && tai);
    assert.deepEqual((await ops(a,'director_dashboard')).students.map(x=>x.id).sort(),[jin,min].sort());
    assert.deepEqual((await ops(b,'director_dashboard')).students.map(x=>x.id),[tai]);
    assert.ok((await ops(a,'director_bind_tag',{student:tai,uid:'01020304'})).error,'other school student cannot be changed');
    assert.equal((await ops(a,'director_bind_tag',{student:jin,uid:'01020304'})).id,jin);
    assert.ok((await ops(a,'director_bind_tag',{student:min,uid:'01020304'})).error,'one student per tag in academy');
    assert.equal((await ops(b,'director_bind_tag',{student:tai,uid:'01020304'})).id,tai,'same physical UID in a different academy stays scoped');
    assert.ok((await ops(a,'director_guardian_code',{student:tai,code:'X1Y2'})).error);
    assert.ok((await ops(a,'director_guardian_code',{student:jin,code:'G1A2'})).expires_at);
    const family = await redeem('guardian','G1A2');
    assert.ok(family.binding_id,JSON.stringify(family));
    assert.equal((await redeem('guardian','G1A2')).binding_id,family.binding_id);
    assert.ok((await redeem('guardian','G1A2','another phone')).error);
    const targets = (school,student) => sql('select * from public.schooltap_guardian_push_targets($1,$2)',[school,student]);
    assert.equal((await targets(a.operational,jin))[0].binding_id,family.binding_id);
    assert.deepEqual(await targets(a.operational,min),[]);
    assert.deepEqual(await targets(b.operational,jin),[]);
    assert.ok((await ops(a,'director_vehicle_code',{code:'V1A2'})).expires_at);
    const vehicle = await redeem('vehicle','V1A2','bus');
    assert.equal(vehicle.school_id,a.operational,JSON.stringify(vehicle));
    assert.match(vehicle.credential,/^stv1_[a-f0-9]{64}$/);
    assert.deepEqual(await redeem('vehicle','V1A2','bus'),vehicle,'vehicle activation is idempotent');
    const busStatus = () => scalar('select public.schooltap_vehicle_reader_status($1) as result',[digest(vehicle.credential)]);
    assert.equal((await busStatus()).school_id,a.operational);
    assert.equal((await scan(vehicle.credential,'A4B3C2D1')).status,'unknown_tag');
    const scanId = randomUUID();
    const first = await scan(vehicle.credential,'01020304',scanId);
    assert.equal(first.event,'BOARD',JSON.stringify(first));
    assert.equal(first.school_id,a.operational);
    assert.deepEqual(await scan(vehicle.credential,'01020304',scanId),first,'network retry replays committed ride');
    assert.equal((await scan(vehicle.credential,'01020304')).status,'duplicate');
    const pushClaim = await scalar('select public.schooltap_reader_push_claim($1,$2,$3,$4,$5) as result',
      [digest(vehicle.credential),a.operational,'BUS-01',first.ride_id,randomUUID()]);
    assert.equal(pushClaim,'claimed','real ride is eligible for the native guardian delivery pipeline');
    const dashboard = await ops(a,'director_dashboard');
    assert.equal(dashboard.rides.length,1);
    assert.equal(dashboard.rides[0].student_name,'Jin');
    assert.equal(dashboard.rides[0].event_type,'BOARD');
    assert.deepEqual((await ops(b,'director_dashboard')).rides,[]);
    await db.exec('reset role');
    await sql('update public.schooltap_students set last_tap_ms=0 where id=$1',[jin]);
    await db.exec('set role service_role');
    assert.equal((await scan(vehicle.credential,'01020304',randomUUID(),'DROPOFF')).event,'ALIGHT');
    assert.equal((await ops(a,'director_dashboard')).rides.length,2);
    assert.ok((await ops(a,'director_guardian_code',{student:min,code:'M1A2'})).expires_at);
    assert.ok((await owner('revoke',{director:a.director,label:'active'})).ok);
    assert.ok((await ops(a,'director_dashboard')).error);
    assert.ok((await ops(a,'director_add_student',{name:'No authority',request:randomUUID()})).error);
    assert.ok((await redeem('guardian','M1A2')).error,'cannot redeem an unused code from a revoked director');
    assert.equal((await ops(b,'director_dashboard')).students.length,1);
  } finally {await db.close();}
});
