import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

test('pilot scan records one event, scopes the credential and enforces the three minute cooldown', async () => {
  const {PGlite} = await import(process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite');
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema schooltap_guardian_reader_private;
      grant usage on schema schooltap_guardian_reader_private to service_role;
      create table schooltap_guardian_reader_private.credential (
        id uuid primary key default gen_random_uuid(), secret_hash text, school_id text, vehicle_id text,
        expires_at timestamptz, revoked_at timestamptz);
      grant select,update on schooltap_guardian_reader_private.credential to service_role;
      create table public.schooltap_students(id text primary key,school_id text,route_id text,name_ko text,
        stop_ko text,stop_en text,nfc_uid text,active_session jsonb,last_tap_ms bigint,updated_at timestamptz);
      create table public.schooltap_ride_logs(id text primary key,school_id text,student_id text,student_name text,
        vehicle_id text,vehicle_name_ko text,vehicle_name_en text,event_type text,tagged_at_ms bigint,
        stop_ko text,stop_en text,phrase_idx integer,auto_gps boolean,stamp_direction text,stamp_day date);
      insert into public.schooltap_students(id,school_id,route_id,name_ko,nfc_uid) values
        ('pilot-child-d9ba56a6e73642838c8d88430172afde','ST-PILOT-D9BA56A6E736','BUS-01','Test Rider','01:02:03:04'),
        ('other','ST-PILOT-D9BA56A6E736','BUS-01','Other','05:06:07:08');
      insert into schooltap_guardian_reader_private.credential(secret_hash,school_id,vehicle_id,expires_at) values
        (repeat('a',64),'ST-PILOT-D9BA56A6E736','BUS-01',now()+interval '1 hour'),
        (repeat('b',64),'OTHER','BUS-01',now()+interval '1 hour');
    `);
    await db.exec(await readFile(new URL('../pilot-reader-secure.sql',import.meta.url),'utf8'));
    const hash='a'.repeat(64), uid='01020304', id=randomUUID();
    const scan = async (h=hash,u=uid,r=id,d='PICKUP') => (await db.query(
      'select public.schooltap_pilot_record_scan($1,$2,$3,$4) result',[h,u,r,d])).rows[0].result;
    for (const role of ['anon','authenticated']) {
      await db.exec('set role '+role);
      await assert.rejects(scan());
      await db.exec('reset role');
    }
    await db.exec('set role service_role');
    assert.equal((await scan('b'.repeat(64))).status,'denied');
    assert.equal((await scan(hash,'05060708')).status,'unknown_tag');
    const board=await scan();
    assert.equal(board.status,'saved'); assert.equal(board.event,'BOARD');
    assert.deepEqual(await scan(),board);
    assert.equal((await scan(hash,uid,randomUUID())).status,'duplicate');
    await db.exec('reset role');
    assert.equal((await db.query('select count(*)::int n from public.schooltap_ride_logs')).rows[0].n,1);
    await db.exec("update public.schooltap_students set last_tap_ms=0 where nfc_uid='01:02:03:04'; set role service_role");
    const exit=await scan(hash,uid,randomUUID(),'DROPOFF');
    assert.equal(exit.status,'saved'); assert.equal(exit.event,'ALIGHT');
    await db.exec('reset role');
    const stamps=(await db.query('select stamp_direction, stamp_day is not null as dated from public.schooltap_ride_logs order by tagged_at_ms')).rows;
    assert.deepEqual(stamps.map(row=>row.stamp_direction),['PICKUP','DROPOFF']);
    assert.ok(stamps.every(row=>row.dated));
    await db.exec("update schooltap_guardian_reader_private.credential set revoked_at=now(); set role service_role");
    assert.equal((await scan()).status,'denied');
    await db.exec(`reset role;
      create schema schooltap_hq_private;
      create schema schooltap_guardian;
      create table schooltap_hq_private.schools(id uuid primary key,name text);
      create table schooltap_guardian.links(school_id text,student_id text);
      grant usage on schema schooltap_hq_private, schooltap_guardian to service_role;
      grant select on schooltap_hq_private.schools, schooltap_guardian.links to service_role;`);
    await db.exec(await readFile(new URL('../hq-reader-scan.sql',import.meta.url),'utf8'));
    await db.exec("update schooltap_guardian_reader_private.credential set revoked_at=null where secret_hash=repeat('a',64); set role service_role");
    const pilotRetry=(await db.query('select public.schooltap_vehicle_record_scan($1,$2,$3,$4) result',[hash,uid,id,'PICKUP'])).rows[0].result;
    assert.equal(pilotRetry.student_name,'Test Rider');
    assert.ok(Number.isInteger(pilotRetry.phrase_idx) && pilotRetry.phrase_idx>=0 && pilotRetry.phrase_idx<20);
    await db.exec('reset role');
    const first=randomUUID(),second=randomUUID(), academy='ST-HQ-'+first, neighbor='ST-HQ-'+second;
    await db.query("insert into schooltap_hq_private.schools values($1,'Alpha'),($2,'Beta')",[first,second]);
    await db.query(`insert into public.schooltap_students(id,school_id,route_id,name_ko,nfc_uid)
      values('a',$1,'BUS-01','Alex','AABBCCDD'),('b',$2,'BUS-01','Bo','AABBCCDD'),
        ('c',$1,'BUS-02','Casey','11223344')`,[academy,neighbor]);
    await db.query(`insert into schooltap_guardian_reader_private.credential(secret_hash,school_id,vehicle_id,expires_at)
      values(repeat('c',64),$1,'BUS-01',now()+interval '1 hour')`,[academy]);
    const newScan=async(params)=> (await db.query('select public.schooltap_vehicle_record_scan($1,$2,$3,$4) r',params)).rows[0].r;
    const scope=async(params)=>(await db.query('select public.schooltap_vehicle_reader_status($1) r',params)).rows[0].r;
    const actual=['c'.repeat(64),'AABBCCDD',randomUUID(),'PICKUP'];
    for (const role of ['anon','authenticated']) {
      await db.exec('set role '+role);
      await assert.rejects(newScan(actual)); await assert.rejects(scope([actual[0]]));
      await db.exec('reset role');
    }
    await db.exec('set role service_role');
    assert.deepEqual(await scope([actual[0]]),{status:'ok',school_id:academy,school_name:'Alpha',vehicle_id:'BUS-01'});
    assert.equal((await newScan([actual[0],'11223344',randomUUID(),'PICKUP'])).status,'unknown_tag');
    const saved=await newScan(actual);
    assert.equal(saved.student_name,'Alex');
    assert.ok(Number.isInteger(saved.phrase_idx) && saved.phrase_idx>=0 && saved.phrase_idx<20);
    assert.equal(saved.status,'saved'); assert.equal(saved.event,'BOARD'); assert.equal(saved.school_id,academy);
    assert.equal(saved.has_guardian,false);
    assert.deepEqual(await newScan(actual),saved);
    assert.equal((await newScan([actual[0],actual[1],actual[2],'DROPOFF'])).status,'invalid');
    assert.equal((await newScan([actual[0],actual[1],randomUUID(),'PICKUP'])).status,'duplicate');
    await db.exec('reset role');
    assert.equal((await db.query('select count(*)::int n from public.schooltap_ride_logs where student_id=$1',['b'])).rows[0].n,0);
    await db.query('insert into schooltap_guardian.links values($1,$2)',[academy,'a']);
    await db.exec("update public.schooltap_students set last_tap_ms=0 where id='a'; set role service_role");
    const off=await newScan([actual[0],actual[1],randomUUID(),'DROPOFF']);
    assert.equal(off.student_name,'Alex');
    assert.equal(off.event,'ALIGHT'); assert.equal(off.has_guardian,true);
    await db.exec("reset role; update schooltap_guardian_reader_private.credential set revoked_at=now(); set role service_role");
    assert.equal((await newScan(actual)).status,'denied'); assert.equal((await scope([actual[0]])).status,'denied');
  } finally { await db.close(); }
});
