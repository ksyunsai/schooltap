import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

const hash = value => createHash('sha256').update(value).digest('hex');
const read = path => readFile(new URL('../'+path,import.meta.url),'utf8');

test('guardian dashboard preserves prior pairings and scopes profile, recorded trips and stamps to each child', async () => {
  const {PGlite} = await import(process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite');
  const db = new PGlite();
  const sql = async (q,args=[]) => (await db.query(q,args)).rows;
  const home = async key => (await sql('select public.schooltap_guardian_dashboard($1) as data',[hash(key)]))[0].data;
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema extensions;
      create table public.schooltap_schools(id text primary key,name_ko text,name_en text,routes jsonb);
      create table public.schooltap_students(id text primary key,school_id text,name_ko text,name_en text,
        stop_ko text, stop_en text, route_id text, active_session jsonb);
      create table public.schooltap_ride_logs(id text primary key, school_id text,student_id text,event_type text,
        tagged_at_ms bigint,vehicle_id text,vehicle_name_ko text,vehicle_name_en text,stop_ko text,stop_en text,stamp_day date,stamp_direction text);
      alter table public.schooltap_students enable row level security;
      alter table public.schooltap_ride_logs enable row level security;
      insert into public.schooltap_schools values('A','한 학원','Academy A','[{"id":"BUS-03","nameKo":"3호차","nameEn":"Maple bus"}]'),
        ('B','다른 학원',null,null);
      insert into public.schooltap_students values('jean','A','진','Jean','정문','Gate','BUS-03',null),
        ('min','A','민',null,null,null,'BUS-01',null),('other','B','아이',null,null,null,'BUS-01',null);
    `);
    await db.exec(await read('guardian-push.sql'));
    const makeDevice = async (key,lang) => (await sql(
      'insert into schooltap_guardian.devices(secret_hash,lang) values($1,$2) returning id',[hash(key),lang]))[0].id;
    const a=await makeDevice('a','en'), b=await makeDevice('b','ko');
    await sql("insert into schooltap_guardian.links values ($1,'A','jean'),($1,'A','min'),($2,'B','other')",[a,b]);
    await db.exec(await read('guardian-dashboard.sql'));
    await db.exec('set role service_role');
    assert.deepEqual(await home('unknown'),null);
    const initial=(await home('a')).children;
    assert.equal(initial.length,2);
    assert.deepEqual(initial.find(c=>c.id==='jean'),{
      id:'jean',name:'Jean',school_name:'Academy A',stop:'Gate',status:'NO_RECORD',vehicle_id:'BUS-03',
      vehicle_name:'Maple bus',stamps:0,rides:[],
    });
    assert.equal(initial.find(c=>c.id==='min').vehicle_name,'Bus 1');
    await db.exec('reset role');
    const legacy=Date.UTC(2026,10,29);
    const cutoff=Date.UTC(2026,11,1);
    const ride=async (school,child,time,day,dir,event='BOARD',prefix='nfc') => sql(
      "insert into public.schooltap_ride_logs values ($1,$2,$3,$4,$5,'BUS-03','3호차','Maple bus','정문','Gate',$6,$7)",
      [prefix+'-'+child+'-'+time,school,child,event,time,day,dir]);
    // Grandfathered balance skips a quick duplicate; the accepted legacy taps are >3 minutes apart.
    for(const mins of [0,2,4]) await ride('A','jean',legacy+mins*60000,null,null);
    for(let i=0;i<32;i++) await ride('A','jean',cutoff+i*240000,'2026-12-01',i===31?'DROPOFF':'PICKUP',i===31?'ALIGHT':'BOARD');
    await ride('B','other',cutoff,'2026-12-01','PICKUP');
    await ride('B','jean',cutoff+32*240000,'2026-12-01','PICKUP');
    await ride('A','jean',cutoff+33*240000,'2026-12-02','PICKUP','ETA');
    await db.exec('set role service_role');
    const child=(await home('a')).children.find(c=>c.id==='jean');
    assert.equal(child.rides.length,30);
    assert.equal(child.rides[0].event_type,'ALIGHT');
    assert.equal(child.rides[0].stop,'Gate');
    assert.equal(child.rides[0].vehicle_name,'Maple bus');
    assert.equal(child.status,'ALIGHTED');
    assert.equal(child.stamps,4,'two legacy taps + one pickup and one drop-off for the new service day');
    assert.equal((await home('b')).children[0].name,'아이');
    assert.equal((await home('b')).children[0].status,'ON_BOARD');
    await sql('delete from schooltap_guardian.links where device_id=$1',[a]);
    assert.deepEqual((await home('a')).children,[]);
    await sql('select public.schooltap_guardian_revoke($1)',[hash('a')]);
    assert.equal(await home('a'),null);
    for(const role of ['anon','authenticated']) {
      await db.exec('reset role; set role '+role);
      await assert.rejects(home('b'),{code:'42501'});
      await assert.rejects(sql('select * from schooltap_guardian.dashboard_rides'),{code:'42501'});
    }
  } finally { await db.close(); }
});

test('dashboard accepts only the device secret and never needs or mutates a push token', async () => {
  const savedFetch=globalThis.fetch;
  let handler,args,calls=0,result={children:[]};
  globalThis.Deno={serve(fn){handler=fn;},env:{get(key){return key==='SUPABASE_URL'?'https://test.invalid':'service-key';}}};
  globalThis.fetch=async (url,options) => {
    calls++;
    assert.equal(url.pathname,'/rest/v1/rpc/schooltap_guardian_dashboard');
    args=JSON.parse(options.body);
    return Response.json(result);
  };
  try {
    const source=await read('functions/guardian-device/index.ts');
    await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
    const secret='a'.repeat(43);
    const req = (extra={}) => handler(new Request('https://test.invalid/',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'dashboard',deviceSecret:secret,...extra})}));
    for(const extra of [{student_id:'x'},{token:'arbitrary'},{deviceSecret:'A1B2'},{lang:'en'}]) assert.equal((await req(extra)).status,400);
    assert.equal(calls,0);
    const response=await req();
    assert.deepEqual(await response.json(),{ok:true,children:[]});
    assert.equal(response.headers.get('Cache-Control'),'no-store');
    assert.deepEqual(args,{p_secret_hash:hash(secret)});
    result=null;
    assert.equal((await req()).status,403);
  } finally {
    globalThis.fetch=savedFetch;
    delete globalThis.Deno;
  }
});
