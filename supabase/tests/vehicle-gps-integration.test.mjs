import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {createVehicleGps} from '../functions/vehicle-gps/handler.ts';
import {academyBootstrap, academyMigrations} from './fixtures/academy.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const lon = 127;
const latitude = metersNorth => 37 + metersNorth / 111195;

async function makeFixture(t) {
  const {PGlite} = await import(process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite');
  const db = new PGlite();
  t.after(() => db.close());
  const query = async (statement, args = []) => (await db.query(statement, args)).rows;
  const value = async (statement, args = []) => (await query(statement, args))[0].value;
  await db.exec(academyBootstrap);
  for (const file of [...academyMigrations, 'guardian-dashboard.sql', 'vehicle-gps.sql', 'vehicle-trip-recovery.sql', 'academy-fleet.sql', 'academy-bus-labels.sql', 'family-approach.sql', 'guardian-overdue.sql']) {
    await db.exec(await readFile(new URL('../' + file, import.meta.url), 'utf8'));
  }
  const owner = randomUUID(), session = randomUUID();
  await query("insert into auth.users values ($1, 'qa@example.invalid', now(), false, null)", [owner]);
  await query('insert into auth.sessions values ($1, $2, null)', [session, owner]);
  await query('insert into schooltap_hq_private.owners (user_id) values ($1)', [owner]);
  async function asFixtureOwner(operation) {
    await db.exec('reset role');
    try { return await operation(); } finally { await db.exec('set role service_role'); }
  }
  // All public operations run with the actual Edge role. Bypass it only to advance
  // timestamps on synthetic rows, or set up an academy-configured default stop.
  await db.exec('set role service_role');
  const rpc = (name, args) => {
    const entries = Object.entries(args);
    const params = entries.map(([key], i) => key + ' => $' + (i + 1)).join(', ');
    return value('select public.' + name + '(' + params + ') as value', entries.map(([,v]) => v));
  };
  const hq = (action, school, label, code) => value('select schooltap_hq_owner($1,$2,$3,$4,null,$5,$6) as value',
    [owner, session, action, school, label, code && hash(code)]);
  const ops = (director, action, name, student, code) => value('select schooltap_hq_director_ops($1,$2,$3,$4,$5,$6,null,$7) as value',
    [director, action, name, action === 'director_add_student' ? 'Academy plaza' : null, randomUUID(), student, code && hash(code)]);
  async function academy(prefix) {
    const {school} = await hq('create_school', null, 'Fixture ' + prefix, null);
    const code = prefix + '1D2';
    await hq('issue_admin', school.id, 'Director', code);
    const result = await value('select schooltap_hq_activate($1,$2,$3,$4) as value', [
      hash(code), hash(prefix), hash(randomUUID()), hash('test network'),
    ]);
    assert.ok(result.credential);
    return hash(result.credential);
  }
  async function enroll(director, child, code, lang = 'ko', installation = code, vehicle = null) {
    const kind = child ? 'guardian' : 'vehicle';
    const issued = vehicle ? await rpc('schooltap_hq_director_fleet',{p_hash:director,
      p_action:'director_vehicle_code',p_vehicle_id:vehicle,p_code_hash:hash(code)})
      : await ops(director, 'director_' + kind + '_code', null, child, code);
    assert.ok(issued.expires_at, JSON.stringify(issued));
    const device = hash('synthetic/' + installation), token = 'fixture-token-unused-' + installation;
    const result = await value('select schooltap_pilot_short_redeem($1,$2,$3,$4,$5,$6,$7) as value',
      [kind,hash(code),device,child ? null : hash('reader/' + code),child ? token : null,child ? lang : null,hash('test network')]);
    assert.ok(result.binding_id || result.credential, JSON.stringify(result));
    return child ? {device, token, binding:result.binding_id} : result.credential;
  }
  const child = async (director, name) => (await ops(director, 'director_add_student', name, null, null)).id;
  const gps = (reader, action, trip, fields = {}) => rpc('schooltap_vehicle_gps',
    {p_hash:hash(reader), p_action:action, p_trip:trip, ...fields});
  const claim = (reader,trip) => rpc('schooltap_gps_claim', {p_hash:hash(reader),p_trip:trip});
  const finish = (event,lease,sent) => rpc('schooltap_gps_finish', {p_event:event,p_lease:lease,p_sent:sent});
  const stop = (guardian, id, lat, lng, label = null) => rpc('schooltap_guardian_stop',
    {p_secret_hash:guardian.device,p_child_id:id,p_lat:lat,p_lon:lng,p_label:label});
  const dashboard = guardian => rpc('schooltap_guardian_dashboard', {p_secret_hash:guardian.device});
  const state = async (guardian,id) => (await dashboard(guardian)).children.find(c => c.id === id).gps;
  const start = async (reader,trip,direction = 'PICKUP') => {
    assert.equal((await gps(reader, 'start', trip, {p_direction:direction})).status, 'ok');
    await asFixtureOwner(() => query("update schooltap_gps_private.trips set started_at=now()-interval '2 minutes' where id=$1", [trip]));
  };
  return {db,query,value,asFixtureOwner,rpc,academy,child,enroll,gps,claim,finish,stop,dashboard,state,start};
}

test('real reader samples drive only the linked family’s approach alert and observed stop passage', async t => {
  const f = await makeFixture(t);
  const a = await f.academy('A'), b = await f.academy('B');
  const child = await f.child(a,'Test child A'), other = await f.child(b,'Test child B');
  const en = await f.enroll(a,child,'A1E2','en'), ko = await f.enroll(a,child,'A2K3'), remote = await f.enroll(b,other,'B1G2');
  const reader = await f.enroll(a,null,'A1V2'), otherReader = await f.enroll(b,null,'B1V2');
  const trip = randomUUID();
  assert.equal((await f.state(en,child)).state,'NO_STOP');
  await f.asFixtureOwner(() => f.query('update public.schooltap_students set stop_lat=$2,stop_lng=$3 where id=$1', [child,latitude(-6500),lon]));
  assert.equal((await f.state(en,child)).stop.source,'academy');
  assert.deepEqual(await f.stop(en,child,latitude(0),lon),{ok:true});
  assert.equal((await f.state(en,child)).stop.label,'My stop');
  assert.deepEqual(await f.stop(en,child,latitude(0),lon,'East plaza'),{ok:true});
  assert.deepEqual(await f.stop(ko,child,latitude(-9000),lon,'West plaza'),{ok:true});
  assert.deepEqual(await f.stop(remote,other,latitude(0),lon,'Other academy'),{ok:true});
  assert.ok((await f.stop(en,other,latitude(0),lon,'foreign')).error);
  assert.ok((await f.stop(en,child,91,lon)).error);
  for (const [family,forbidden] of [[en,'West plaza'],[ko,'East plaza'],[remote,'East plaza']]) {
    assert.ok(!JSON.stringify(await f.dashboard(family)).includes(forbidden));
  }
  for (const role of ['anon','authenticated']) {
    await f.db.exec('set role ' + role);
    await assert.rejects(f.stop(en,child,null,null),{code:'42501'});
    await assert.rejects(f.claim(reader,trip),{code:'42501'});
    await assert.rejects(f.gps(reader,'start',trip,{p_direction:'PICKUP'}),{code:'42501'});
    await assert.rejects(f.query('select * from schooltap_gps_private.trips'),{code:'42501'});
  }
  await f.db.exec('set role service_role');
  await f.start(reader,trip);
  assert.equal((await f.state(en,child)).state,'WAITING');
  assert.equal((await f.state(remote,other)).state,'OFF');
  const base = Date.now()-77000;
  const fields = (seconds,meters,accuracy=5) => ({p_lat:latitude(meters),p_lon:lon,p_accuracy:accuracy,p_at:base+seconds*1000});
  const sample = (seconds,meters,accuracy) => f.gps(reader,'sample',trip,fields(seconds,meters,accuracy));
  assert.notEqual((await f.gps(otherReader,'sample',trip,fields(0,2150))).status,'ok');
  assert.notEqual((await f.gps(otherReader,'end',trip)).status,'ok');
  assert.notEqual((await sample(-120,2150)).status,'ok');
  assert.notEqual((await sample(0,2150,150)).status,'ok');
  assert.equal((await f.state(en,child)).bus,null);
  assert.equal((await sample(0,2150)).status,'ok');
  assert.deepEqual(await f.claim(reader,trip),[]);
  assert.equal((await sample(10,1750)).status,'ok');
  assert.equal((await f.state(en,child)).state,'APPROACHING');
  assert.equal((await f.state(ko,child)).state,'TRACKING');
  assert.equal((await f.state(remote,other)).bus,null);
  assert.deepEqual(await f.claim(otherReader,trip),[]);
  const [event,...extra] = await f.claim(reader,trip);
  assert.equal(extra.length,0);
  assert.equal(event.binding_id,en.binding);
  assert.equal(event.lang,'en');
  assert.equal(event.token,en.token);
  assert.deepEqual(await f.claim(reader,trip),[],'two workers cannot lease the same delivery');
  assert.equal(await f.finish(event.event_id,randomUUID(),true),false);
  // Simulate an Edge process disappearing after a send. Reclaim the original
  // event via the HTTP handler with an in-memory FCM sink, never a real sender.
  await f.asFixtureOwner(() => f.query("update schooltap_gps_private.family_approaches set lease_until=now()-interval '1 second' where event_id=$1",[event.event_id]));
  const sent = [];
  const edge = createVehicleGps({rpc:f.rpc, send:async (...args) => {sent.push(args); return 'sent';}});
  const httpSample = async (seconds,meters) => {
    const {p_lat:lat,p_lon:lng,p_accuracy:accuracy,p_at:at} = fields(seconds,meters);
    const payload = {action:'sample',trip_id:trip,lat,lon:lng,accuracy,at};
    const response = await edge(new Request('https://example.invalid/vehicle-gps',{method:'POST',
      headers:{Authorization:'Bearer '+reader,'Content-Type':'application/json'},body:JSON.stringify(payload)}));
    assert.equal(response.status,200);
    return response.json();
  };
  await httpSample(10,1750);
  assert.equal(sent.length,1);
  assert.equal(sent[0][0].binding_id,en.binding);
  assert.equal(sent[0][1],'APPROACHING_10M');
  assert.equal(sent[0][2],hash('SchoolTap/gps/approach/v1/'+event.event_id));
  assert.equal(sent[0][4],hash(en.binding.toLowerCase()+':'+child),'opaque notification reference resolves the right sibling in the app');
  for (const privateValue of ['East plaza',child,'Test child A',ko.token,remote.token]) {
    assert.ok(!JSON.stringify(sent).includes(privateValue));
  }
  await httpSample(10,1750);
  assert.equal(sent.length,1,'replayed GPS fix cannot send a second approach alert');
  assert.notEqual((await sample(12,22000)).status,'ok','impossible motion does not replace the last good fix');
  assert.equal((await sample(20,1320)).status,'ok');
  assert.equal((await sample(30,875)).status,'ok');
  assert.equal((await sample(40,420)).status,'ok');
  assert.equal((await sample(50,65)).status,'ok');
  assert.equal((await f.state(en,child)).at_stop_at,null,'one near fix cannot confirm arrival');
  assert.equal((await sample(55,35)).status,'ok');
  assert.equal((await f.state(en,child)).state,'AT_STOP');
  assert.equal((await sample(62,-240)).status,'ok');
  assert.equal((await f.state(en,child)).passed_at,null,'one far fix cannot confirm departure');
  assert.equal((await sample(68,-310)).status,'ok');
  const passed = await f.state(en,child);
  assert.equal(passed.state,'PASSED');
  assert.equal(passed.passed_at,base+68000);
  assert.equal((await f.state(ko,child)).passed_at,null);
  assert.deepEqual(await f.claim(reader,trip),[]);
  assert.deepEqual((await f.dashboard(en)).children[0].rides,[],'GPS passage never manufactures a boarding or alighting tap');
  assert.deepEqual(await f.stop(en,child,null,null),{ok:true});
  assert.equal((await f.state(en,child)).stop.source,'academy');
  assert.equal((await f.state(en,child)).passed_at,null,'evidence is tied to the old stop');
  assert.equal((await f.state(ko,child)).stop.label,'West plaza');
  assert.equal((await f.gps(reader,'end',trip)).status,'ok');
  assert.equal((await f.state(en,child)).bus,null);
  assert.notEqual((await sample(76,-350)).status,'ok');
  const next = randomUUID();
  await f.start(reader,next,'DROPOFF');
  assert.notEqual((await f.gps(reader,'end',trip)).status,'ok');
  assert.equal((await f.state(en,child)).trip_id,next);
  assert.equal((await f.gps(reader,'end',next)).status,'ok');
  assert.notEqual((await f.gps(reader,'start',trip,{p_direction:'PICKUP'})).status,'ok','a delayed old start cannot reopen a completed trip');
});

test('GPS gaps, unlinking and revoked vehicles do not create misleading stop events', async t => {
  const f = await makeFixture(t);
  const school = await f.academy('C');
  const child = await f.child(school,'Test child C');
  const family = await f.enroll(school,child,'C1G2');
  const reader = await f.enroll(school,null,'C1V2');
  assert.deepEqual(await f.stop(family,child,latitude(0),lon,'Test plaza'),{ok:true});
  let trip = randomUUID();
  await f.start(reader,trip);
  let base = Date.now()-70000;
  const fix = (seconds,meters,accuracy=5) => f.gps(reader,'sample',trip,
    {p_at:base+seconds*1000,p_lat:latitude(meters),p_lon:lon,p_accuracy:accuracy});
  assert.equal((await fix(0,40)).status,'ok');
  assert.equal((await fix(5,45)).status,'ok');
  assert.equal((await f.state(family,child)).state,'AT_STOP');
  // Advance the synthetic clock by aging just the two saved observations.
  await f.asFixtureOwner(async () => {
    await f.query('update schooltap_gps_private.trips set sample_at=sample_at-120000 where id=$1',[trip]);
    await f.query('update schooltap_gps_private.progress set observed_at=observed_at-120000 where trip_id=$1',[trip]);
  });
  const stale = await f.state(family,child);
  assert.equal(stale.state,'STALE');
  assert.equal(stale.bus,null);
  assert.equal(stale.distance_m,null);
  assert.equal((await fix(15,350)).status,'ok');
  assert.equal((await fix(22,475)).status,'ok');
  assert.equal((await f.state(family,child)).passed_at,null,'an unobserved departure remains unconfirmed');

  assert.equal((await f.gps(reader,'end',trip)).status,'ok');
  trip = randomUUID();
  await f.start(reader,trip);
  base = Date.now()-70000;
  assert.equal((await fix(0,2200)).status,'ok');
  assert.equal((await fix(10,1830)).status,'ok');
  assert.deepEqual(await f.stop(family,child,latitude(-10000),lon,'Replacement stop'),{ok:true});
  assert.deepEqual(await f.claim(reader,trip),[],'changing a pending target cancels obsolete delivery');
  assert.deepEqual(await f.stop(family,child,latitude(0),lon,'Test plaza'),{ok:true});
  assert.equal((await fix(20,1450)).status,'ok');
  assert.equal((await fix(30,1050)).status,'ok');
  assert.deepEqual(await f.claim(reader,trip),[],'editing back cannot generate an extra alert for the same trip');

  assert.equal((await f.gps(reader,'end',trip)).status,'ok');
  trip = randomUUID();
  await f.start(reader,trip);
  base = Date.now()-70000;
  // A slow-moving bus can establish a trend across several short movements.
  for (const [seconds,meters] of [[0,1980],[10,1968],[20,1956]]) {
    assert.equal((await fix(seconds,meters)).status,'ok');
    assert.deepEqual(await f.claim(reader,trip),[]);
  }
  assert.equal((await fix(30,1944)).status,'ok');
  const deliveries = await f.claim(reader,trip);
  assert.equal(deliveries.length,1,'a genuinely new trip can generate its own alert');
  const [{event_id,lease_id}] = deliveries;
  assert.equal(await f.finish(event_id,lease_id,false),true);
  await f.asFixtureOwner(() => f.query("update schooltap_gps_private.family_approaches set lease_until=now()-interval '1 second' where event_id=$1",[event_id]));
  await f.asFixtureOwner(() => f.query('update schooltap_guardian_reader_private.credential set revoked_at=now() where secret_hash=$1',[hash(reader)]));
  assert.equal((await fix(40,1900)).status,'denied');
  assert.deepEqual(await f.claim(reader,trip),[]);
  const offline = await f.state(family,child);
  assert.equal(offline.active,false);
  assert.equal(offline.bus,null);
  await f.rpc('schooltap_guardian_revoke',{p_secret_hash:family.device});
  assert.equal(await f.dashboard(family),null);
  assert.ok((await f.stop(family,child,37,127)).error);
  const counts = await f.asFixtureOwner(() => f.query(
    'select (select count(*) from schooltap_gps_private.stops) as stops,(select count(*) from schooltap_gps_private.alerts) as alerts,(select count(*) from schooltap_gps_private.progress) as progress'));
  assert.deepEqual(counts,[{stops:0,alerts:0,progress:0}]);
});

test('trip recovery resumes only the bound vehicle and protects a reporting reader from replacement',async t=>{
  const f=await makeFixture(t), director=await f.academy('A'), second=await f.academy('B');
  const first=await f.enroll(director,null,'A2V2'), spare=await f.enroll(director,null,'A3V3'),
    outsider=await f.enroll(second,null,'B2V2');
  const api=createVehicleGps({rpc:f.rpc,send:async()=>{throw new Error('no push expected');}});
  const call=async(token,body)=>{
    const res=await api(new Request('https://unit.invalid/vehicle-gps',{method:'POST',headers:{
      Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)}));
    return {http:res.status,...await res.json()};
  };
  const current=token=>call(token,{action:'current'});
  const trip=randomUUID(),next=randomUUID();
  const replace=(token,ticket,id=next)=>call(token,{action:'replace_stale',trip_id:id,direction:'DROPOFF',ticket});
  await f.db.exec('reset role');
  for (const role of ['anon','authenticated']) {
    assert.equal(await f.value("select has_function_privilege($1,'public.schooltap_vehicle_trip_control(text,text,uuid,text,text)','execute') as value",[role]),false);
  }
  await f.db.exec('set role service_role');
  assert.equal((await current(first)).state,'idle');
  assert.equal((await f.gps(first,'start',trip,{p_direction:'PICKUP'})).status,'ok');
  assert.deepEqual(await current(first),{http:200,status:'ok',state:'owned',trip_id:trip,direction:'PICKUP'});
  assert.deepEqual(await current(spare),{http:200,status:'ok',state:'busy'});
  assert.equal((await current(outsider)).state,'idle');
  assert.equal((await replace(spare,'c'.repeat(64))).http,409);
  assert.equal((await call(spare,{action:'current',school_id:'OTHER'})).http,400);
  assert.equal((await call(spare,{action:'replace_stale',trip_id:next,direction:'PICKUP'})).http,400);
  assert.equal((await f.gps(spare,'end',trip)).status,'inactive');
  const age=minutes=>f.asFixtureOwner(()=>f.query("update schooltap_gps_private.trips set started_at=now()-($2 * interval '1 minute'),sample_at=null where id=$1",[trip,minutes]));
  await age(3);
  const offer=await current(spare);assert.match(offer.ticket,/^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(offer).sort(),['http','state','status','ticket']); assert.equal(offer.state,'stale');
  assert.equal((await replace(outsider,offer.ticket)).http,409);
  assert.equal((await f.gps(first,'sample',trip,{p_lat:37,p_lon:127,p_accuracy:5,p_at:Date.now()})).status,'ok');
  assert.equal((await replace(spare,offer.ticket)).status,'changed');
  assert.equal((await current(first)).trip_id,trip);
  await age(12);
  assert.equal((await current(spare)).state,'idle'); // normal new start is available after the existing lease expires
  await age(3);
  const latest=await current(spare);
  const used=randomUUID();
  await f.query("insert into schooltap_gps_private.start_receipts(id,credential_id,expires_at) select $1,id,expires_at from schooltap_guardian_reader_private.credential where secret_hash=$2",[used,hash(spare)]);
  assert.equal((await replace(spare,latest.ticket,used)).http,409);
  assert.equal((await current(first)).trip_id,trip,'a failed replacement must roll back the prior end');
  assert.equal((await replace(spare,latest.ticket)).trip_id,next);
  assert.equal((await replace(spare,latest.ticket)).trip_id,next,'lost replacement response can be retried');
  assert.equal((await f.gps(first,'end',trip)).status,'inactive');
  assert.equal((await current(spare)).direction,'DROPOFF');
  assert.equal((await f.gps(spare,'end',next)).status,'ok');
  assert.equal((await current(spare)).state,'idle');
  assert.equal((await replace(spare,latest.ticket)).status,'changed','old confirmation cannot reopen an ended run');
  assert.equal((await current('stv1_'+'0'.repeat(64))).http,403);
});

test('two buses, two family phones, three children: one approach per family and trip, individual tap receipts', async t => {
  const f = await makeFixture(t), director=await f.academy('A'), otherDirector=await f.academy('B');
  const fleet=(action,args={},auth=director)=>f.rpc('schooltap_hq_director_fleet',{p_hash:auth,p_action:action,...args});
  const oldest=await f.child(director,'First sibling'), youngest=await f.child(director,'Second sibling');
  const add={p_name:'Other child',p_stop:'East',p_request_id:randomUUID(),p_vehicle_id:'BUS-02'};
  const third=(await fleet('director_add_student',add)).id;
  assert.ok(third);
  assert.equal((await fleet('director_add_student',add)).id,third);
  const change=(student,from,to,auth)=>fleet('director_set_vehicle',{p_student_id:student,p_previous_vehicle:from,p_vehicle_id:to},auth);
  assert.equal((await change(third,'BUS-02','BUS-01',otherDirector)).error,'not_found');
  assert.equal((await change(third,'BUS-02','BUS-01')).vehicle_id,'BUS-01');
  assert.equal((await change(third,'BUS-01','BUS-02')).vehicle_id,'BUS-02');
  assert.equal((await change(third,'BUS-99','BUS-01')).error,'invalid');
  const siblingPhone=await f.enroll(director,oldest,'A2G2','ko','family-one');
  const alsoSiblingPhone=await f.enroll(director,youngest,'A2G3','ko','family-one');
  const otherPhone=await f.enroll(director,third,'A2G4','en','family-two');
  assert.deepEqual(siblingPhone,alsoSiblingPhone,'two invites preserve one installation and both links');
  assert.deepEqual((await f.dashboard(siblingPhone)).children.map(c=>c.id).sort(),[oldest,youngest].sort());
  assert.deepEqual((await f.dashboard(otherPhone)).children.map(c=>[c.id,c.vehicle_name]),[[third,'Bus 2']]);
  const redeem=(code)=>f.value('select schooltap_pilot_short_redeem($1,$2,$3,$4,null,null,$5) as value',
    ['vehicle',hash(code),hash('install/'+code),hash('reader/'+code),hash('network')]);
  for (const [code,vehicle] of [['A2V2','BUS-01'],['A2V3','BUS-02'],['A2V4','BUS-02']]) {
    assert.equal((await fleet('director_vehicle_code',{p_code_hash:hash(code),p_vehicle_id:vehicle})).vehicle_id,vehicle);
  }
  assert.ok((await redeem('A2V3')).error,'reissuing bus 2 invalidates only its outstanding code');
  const one=await redeem('A2V2'), two=await redeem('A2V4');
  assert.deepEqual([one.vehicle_id,two.vehicle_id],['BUS-01','BUS-02']);
  for (const [id,tag] of [[oldest,'04010001'],[youngest,'04010002'],[third,'04020001']])
    assert.equal((await fleet('director_bind_tag',{p_student_id:id,p_uid:tag})).id,id);
  for (const [phone,child] of [[siblingPhone,oldest],[siblingPhone,youngest],[otherPhone,third]])
    await f.stop(phone,child,latitude(0),lon);
  const t1=randomUUID(),t2=randomUUID();
  await f.start(one.credential,t1);
  await f.start(two.credential,t2);
  const base=Date.now()-70000;
  const fix=(v,id,sec,meters)=>f.gps(v.credential,'sample',id,{p_at:base+sec*1000,p_lat:latitude(meters),p_lon:lon,p_accuracy:5});
  const notices=[];
  const edge=createVehicleGps({rpc:f.rpc,send:async (...packet)=>{notices.push(packet);return 'sent';}});
  const sendAt=async(v,id,offset=20)=>{
    const res=await edge(new Request('https://fixture.invalid/vehicle-gps',{method:'POST',headers:{Authorization:'Bearer '+v.credential,'Content-Type':'application/json'},
      body:JSON.stringify({action:'sample',trip_id:id,at:base+offset*1000,lat:latitude(1300),lon,accuracy:5})}));
    assert.equal(res.status,200);
  };
  for(const [v,id] of [[one,t1],[two,t2]]) {
    await fix(v,id,0,2190); await fix(v,id,10,1730);
    await sendAt(v,id); await sendAt(v,id,25);
  }
  assert.deepEqual(notices.map(([target,event])=>[target.binding_id,event]),[
    [siblingPhone.binding,'APPROACHING_10M'],[otherPhone.binding,'APPROACHING_10M']]);
  for(const id of [oldest,youngest]) assert.equal((await f.state(siblingPhone,id)).state,'APPROACHING');
  assert.equal((await f.state(otherPhone,third)).trip_id,t2);
  assert.deepEqual(await f.claim(one.credential,t1),[]);
  const scan=(v,tag)=>f.rpc('schooltap_vehicle_record_scan',{p_hash:hash(v.credential),p_uid:tag,p_request_id:randomUUID(),p_direction:'PICKUP'});
  assert.equal((await scan(two,'04010001')).status,'unknown_tag');
  assert.equal((await scan(one,'04020001')).status,'unknown_tag');
  for(const [v,tag,family] of [[one,'04010001',siblingPhone],[one,'04010002',siblingPhone],[two,'04020001',otherPhone]]) {
    const ride=await scan(v,tag);
    assert.equal(ride.event,'BOARD');
    const childId=tag==='04010001'?oldest:tag==='04010002'?youngest:third;
    const targets=await f.query('select binding_id from public.schooltap_guardian_push_targets($1,$2)',[ride.school_id,childId]);
    assert.deepEqual(targets,[{binding_id:family.binding}]);
  }
  assert.equal((await change(youngest,'BUS-01','BUS-02')).error,'on_board');
  assert.deepEqual((await f.dashboard(siblingPhone)).children.map(c=>[c.status,c.rides.length]),[['ON_BOARD',1],['ON_BOARD',1]]);
  assert.equal((await f.dashboard(otherPhone)).children[0].rides[0].vehicle_name,'Bus 2');
  await f.asFixtureOwner(()=>f.query('update public.schooltap_students set last_tap_ms=0'));
  for (const [v,tag] of [[one,'04010001'],[one,'04010002'],[two,'04020001']]) assert.equal((await scan(v,tag)).event,'ALIGHT');
  assert.deepEqual((await f.dashboard(siblingPhone)).children.map(c=>c.rides.length),[2,2]);
  await f.gps(one.credential,'end',t1);
  const next=randomUUID(); await f.start(one.credential,next,'DROPOFF');
  await fix(one,next,30,2180); await fix(one,next,40,1720); await sendAt(one,next,50);
  assert.equal(notices.length,3,'new run again alerts the siblings’ phone once');
  assert.notEqual(notices[0][2],notices[2][2]);
  assert.equal((await f.rpc('schooltap_vehicle_trip_control',{p_hash:hash(two.credential),p_action:'current'})).trip_id,t2);
  assert.ok((await fleet('director_dashboard')).rides.every(r=>['BUS-01','BUS-02'].includes(r.vehicle_id)));
});

test('family alert survives a worker timeout and removal of the first eligible sibling, with a single stable phone event ID',async t=>{
  const f=await makeFixture(t), d=await f.academy('A');
  const a=await f.child(d,'Sibling A'), b=await f.child(d,'Sibling B');
  const phone=await f.enroll(d,a,'A4G2','ko','siblings');
  await f.enroll(d,b,'A4G3','ko','siblings');
  // A second independently linked phone still gets its own notification.
  const second=await f.enroll(d,b,'A4G4','en','second');
  for(const [p,id] of [[phone,a],[phone,b],[second,b]]) await f.stop(p,id,latitude(0),lon);
  const reader=await f.enroll(d,null,'A4V2'), trip=randomUUID(); await f.start(reader,trip);
  const base=Date.now()-55000;
  const fix=(s,m)=>f.gps(reader,'sample',trip,{p_at:base+s*1000,p_lat:latitude(m),p_lon:lon,p_accuracy:5});
  await fix(0,2200); await fix(10,1700);
  const leased=await f.claim(reader,trip);
  assert.equal(leased.length,2);
  const first=leased.find(j=>j.binding_id===phone.binding), other=leased.find(j=>j.binding_id===second.binding);
  assert.deepEqual(await f.claim(reader,trip),[]);
  assert.equal(await f.finish(other.event_id,other.lease_id,true),true);
  await f.query('delete from schooltap_guardian.links where device_id=$1 and student_id=$2',[phone.binding,first.child_id]);
  await f.asFixtureOwner(()=>f.query("update schooltap_gps_private.family_approaches set lease_until=now()-interval '1 second' where event_id=$1",[first.event_id]));
  const [again,...rest]=await f.claim(reader,trip);
  assert.deepEqual(rest,[]);
  assert.equal(again.event_id,first.event_id);
  assert.notEqual(again.child_id,first.child_id);
  assert.notEqual(again.lease_id,first.lease_id);
  assert.equal(await f.finish(first.event_id,first.lease_id,true),false);
  assert.equal(await f.finish(again.event_id,again.lease_id,true),true);
  await fix(20,1300);
  assert.deepEqual(await f.claim(reader,trip),[]);
});

test('a later sibling stop stays silent on the same run, and the same phone gets a new approach for a different bus',async t=>{
  const f=await makeFixture(t), director=await f.academy('A'), siblings=await Promise.all(['a','b','c'].map(
    name=>f.child(director,name)));
  const [early,late,secondBusChild]=siblings;
  assert.equal((await f.rpc('schooltap_hq_director_fleet',{p_hash:director,p_action:'director_set_vehicle',
    p_student_id:secondBusChild,p_previous_vehicle:'BUS-01',p_vehicle_id:'BUS-02'})).vehicle_id,'BUS-02');
  let phone;
  for (const [i,id] of siblings.entries()) phone=await f.enroll(director,id,'A5G'+(i+2),'en','same-phone');
  const r1=await f.enroll(director,null,'A5V2'), r2=await f.enroll(director,null,'A5V3','en','second-reader','BUS-02');
  await f.stop(phone,early,latitude(0),lon); await f.stop(phone,late,latitude(-2300),lon);
  await f.stop(phone,secondBusChild,latitude(0),lon);
  const t1=randomUUID(),t2=randomUUID(); await f.start(r1,t1); await f.start(r2,t2);
  const base=Date.now()-80000;
  const fix=(reader,trip,s,m)=>f.gps(reader,'sample',trip,{p_at:base+s*1000,p_lat:latitude(m),p_lon:lon,p_accuracy:5});
  for(const [reader,trip] of [[r1,t1],[r2,t2]]) {
    await fix(reader,trip,0,2150); await fix(reader,trip,10,1700);
  }
  const [first]=await f.claim(r1,t1), [another]=await f.claim(r2,t2);
  assert.equal(first.binding_id,phone.binding); assert.equal(another.binding_id,phone.binding);
  assert.notEqual(first.event_id,another.event_id);
  assert.equal(await f.finish(first.event_id,first.lease_id,true),true);
  assert.equal(await f.finish(another.event_id,another.lease_id,true),true);
  // The later stop enters the radius after the earlier alert was accepted.
  await fix(r1,t1,35,200); await fix(r1,t1,55,-590);
  assert.equal((await f.state(phone,late)).state,'APPROACHING');
  assert.deepEqual(await f.claim(r1,t1),[]);

  // The one-hour missing-exit reminder is a child-specific exception, including on one phone.
  for(const [i,id] of [early,late].entries()) {
    const tag='0403000'+i;
    await f.rpc('schooltap_hq_director_fleet',{p_hash:director,p_action:'director_bind_tag',p_student_id:id,p_uid:tag});
    const req=randomUUID();
    const board=await f.rpc('schooltap_vehicle_record_scan',{p_hash:hash(r1),p_uid:tag,p_direction:'PICKUP',p_request_id:req});
    assert.equal(board.event,'BOARD');
    await f.asFixtureOwner(async()=>{
      const [receipt]=await f.query('delete from schooltap_guardian_reader_private.pilot_requests where ride_id=$1 returning credential_id',[board.ride_id]);
      const ms=Date.now()-3_602_000, newId='nfc-'+id+'-'+ms;
      await f.query('update public.schooltap_ride_logs set id=$2,tagged_at_ms=$3 where id=$1',[board.ride_id,newId,ms]);
      await f.query("update public.schooltap_students set active_session=jsonb_set(active_session,'{boardTimeMs}',to_jsonb($2::bigint)),last_tap_ms=$2 where id=$1",[id,ms]);
      await f.query('insert into schooltap_guardian_reader_private.pilot_requests values($1,$2,$3)',[receipt.credential_id,req,newId]);
    });
  }
  await f.asFixtureOwner(()=>f.query("insert into schooltap_overdue_private.config(endpoint,anon_jwt,enabled_at) values('https://test.invalid','fixture',now()-interval '2 hours')"));
  const jobs=await f.asFixtureOwner(()=>f.query('select * from schooltap_overdue_private.reserve()'));
  assert.equal(jobs.length,2);
  const targets=[];
  for(const job of jobs) {
    const row=await f.rpc('schooltap_overdue_take',{p_event:job.event_id,p_hash:hash(job.proof)});
    assert.equal(row.binding_id,phone.binding); targets.push(row.child_id);
  }
  assert.deepEqual(targets.sort(),[early,late].sort());
});
