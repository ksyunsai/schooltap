import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {academyBootstrap, academyMigrations} from './fixtures/academy.mjs';
import {overdueHandler} from '../functions/guardian-overdue/handler.ts';

const hash = value => createHash('sha256').update(value).digest('hex');
const minute = 60_000;
const uid = '04010203';

async function fixture(t) {
  const {PGlite} = await import(process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite');
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(academyBootstrap);
  for (const file of [...academyMigrations, 'guardian-overdue.sql']) {
    await db.exec(await readFile(new URL('../' + file, import.meta.url), 'utf8'));
  }
  const query = async (sql, params=[]) => (await db.query(sql,params)).rows;
  const scalar = async (sql,params=[]) => (await query(sql,params))[0].value;
  const asScheduler = async fn => {
    await db.exec('reset role');
    try { return await fn(); } finally { await db.exec('set role service_role'); }
  };
  const rpc = (name,args) => {
    const parameters = Object.keys(args).map((key,i) => key+' => $'+(i+1)).join(',');
    return scalar('select public.'+name+'('+parameters+') as value', Object.values(args));
  };
  const reserve = () => asScheduler(() => query('select * from schooltap_overdue_private.reserve()'));
  const academy = randomUUID(), school = 'ST-HQ-'+academy, child=randomUUID(), reader=hash(randomUUID());
  await query('insert into schooltap_hq_private.schools(id,name) values($1,$2)',[academy,'Test academy']);
  await query('insert into public.schooltap_schools(id,name_ko) values($1,$2)',[school,'Test academy']);
  await query('insert into public.schooltap_students(id,school_id,name_ko,invite_code,nfc_uid) values($1,$2,$3,$4,$5)',
    [child,school,'Test student',randomUUID(),uid]);
  const credential = await scalar("insert into schooltap_guardian_reader_private.credential(school_id,vehicle_id,secret_hash,expires_at) values($1,'BUS-01',$2,now()+interval '1 day') returning id as value",[school,reader]);
  await query("insert into schooltap_overdue_private.config(endpoint,anon_jwt,enabled_at) values('https://test.invalid','fixture',now()-interval '2 hours')");
  async function device(lang,linked=true) {
    const token='fixture-'+randomUUID();
    const id=await scalar('insert into schooltap_guardian.devices(secret_hash,token,lang) values($1,$2,$3) returning id as value',[hash(randomUUID()),token,lang]);
    if (linked) await query('insert into schooltap_guardian.links(device_id,school_id,student_id) values($1,$2,$3)',[id,school,child]);
    return {id,token,lang};
  }
  const scan = () => rpc('schooltap_vehicle_record_scan',{p_hash:reader,p_uid:uid,p_request_id:randomUUID(),p_direction:'PICKUP'});
  const board = async () => {
    const result=await scan();
    assert.equal(result.event,'BOARD');
    return result.ride_id;
  };
  // Advance only this boarding in the disposable database. Retain a genuine vehicle receipt
  // and the same server-issued ID and active_session relationship as a normal reader scan.
  const age = (prior,elapsedMs) => asScheduler(async () => {
    const timestamp=Date.now()-elapsedMs, id='nfc-'+child+'-'+timestamp;
    const [{request_id}]=await query('delete from schooltap_guardian_reader_private.pilot_requests where ride_id=$1 returning request_id',[prior]);
    await query('update public.schooltap_ride_logs set id=$2,tagged_at_ms=$3 where id=$1',[prior,id,timestamp]);
    await query('insert into schooltap_guardian_reader_private.pilot_requests(credential_id,request_id,ride_id) values($1,$2,$3)',[credential,request_id,id]);
    await query("update public.schooltap_students set active_session=jsonb_set(active_session,'{boardTimeMs}',to_jsonb($2::bigint)),last_tap_ms=$2 where id=$1",[child,timestamp]);
    return id;
  });
  const request = (edge,wake,method='POST') => edge(new Request('https://fixture.invalid/guardian-overdue',{
    method,headers:{'X-SchoolTap-Reminder':wake.event_id+'.'+wake.proof},
  }));
  await db.exec('set role service_role');
  return {db,query,rpc,asScheduler,reserve,device,school,child,scan,board,age,request};
}

test('one hour threshold, per-linked-phone targeting, current language and idempotent native delivery',async t=>{
  const f=await fixture(t), ko=await f.device('ko'), en=await f.device('en');
  await f.device('en',false);
  let id=await f.age(await f.board(),60*minute-5_000);
  assert.deepEqual(await f.reserve(),[],'no reminder before a full hour');
  id=await f.age(id,60*minute+50);
  const jobs=await f.reserve();
  assert.equal(jobs.length,2);
  assert.deepEqual(await f.reserve(),[],'a second worker cannot reserve a live lease');
  const messages=[];
  const edge=overdueHandler(f.rpc,async (...args)=>{messages.push(args);return 'sent';});
  const bogus={...jobs[0],proof:'0'.repeat(64)};
  assert.equal((await f.request(edge,bogus)).status,403);
  assert.equal((await f.request(edge,jobs[0],'GET')).status,405);
  // Token refresh after enqueue must not cause an alert to the old registration.
  ko.token='fixture-rotated-'+randomUUID();
  await f.query('update schooltap_guardian.devices set token=$1 where id=$2',[ko.token,ko.id]);
  for (const job of jobs) {
    assert.equal((await f.request(edge,job)).status,204);
    assert.equal((await f.request(edge,job)).status,403,'a consumed wake cannot replay');
  }
  assert.equal(messages.length,2);
  for(const phone of [ko,en]) {
    const [target,event,identity,ttl,ref]=messages.find(([target])=>target.binding_id===phone.id);
    assert.deepEqual(target,{binding_id:phone.id,token:phone.token,lang:phone.lang});
    assert.equal(event,'NO_ALIGHT_1H');
    assert.match(identity,/^[0-9a-f]{64}$/);
    assert.ok(ttl>0 && ttl<=900);
    assert.equal(ref,hash(phone.id+':'+f.child));
  }
  assert.equal(new Set(messages.map(message=>message[2])).size,2);
  assert.deepEqual(await f.reserve(),[]);
  assert.deepEqual(await f.query('select count(*)::int as n from schooltap_overdue_private.deliveries where sent_at is not null and ride_id=$1',[id]),[{n:2}]);
});

test('alighting before the cutoff, after leasing, expired rides and unrelated receipts cause no push',async t=>{
  const f=await fixture(t), phone=await f.device('ko');
  let id=await f.age(await f.board(),59*minute);
  assert.equal((await f.scan()).event,'ALIGHT');
  assert.deepEqual(await f.reserve(),[]);
  const newBoard = async () => {
    await f.asScheduler(()=>f.query('update public.schooltap_students set last_tap_ms=0 where id=$1',[f.child]));
    return f.board();
  };
  id=await f.age(await newBoard(),61*minute);
  const [wake]=await f.reserve();
  assert.ok(wake);
  assert.equal((await f.scan()).event,'ALIGHT');
  const unexpected=[];
  const edge=overdueHandler(f.rpc,async (...msg)=>{unexpected.push(msg);return 'sent';});
  assert.equal((await f.request(edge,wake)).status,204);
  assert.deepEqual(await f.reserve(),[]);
  id=await f.age(await newBoard(),76*minute);
  assert.deepEqual(await f.reserve(),[],'expired reminder does not run late');
  id=await f.age(id,61*minute);
  await f.asScheduler(()=>f.query('update schooltap_overdue_private.config set enabled_at=now()'));
  assert.deepEqual(await f.reserve(),[],'deployment does not notify from old trips');
  await f.asScheduler(()=>f.query("update schooltap_overdue_private.config set enabled_at=now()-interval '2 hours'"));
  const [pending]=await f.reserve();
  await f.query('delete from schooltap_guardian.links where device_id=$1',[phone.id]);
  assert.equal((await f.request(edge,pending)).status,403,'unlinked family is cancelled');
  await f.device('en');
  await f.asScheduler(()=>f.query('delete from schooltap_guardian_reader_private.pilot_requests where ride_id=$1',[id]));
  assert.deepEqual(await f.reserve(),[],'a ride without a reader receipt cannot be delivered');
  assert.deepEqual(unexpected,[]);
});

test('transient FCM failure retries the same event, and obsolete proofs cannot clear refreshed tokens',async t=>{
  const f=await fixture(t), phone=await f.device('ko');
  await f.age(await f.board(),65*minute);
  const [wake]=await f.reserve();
  const seen=[];
  const fail=overdueHandler(f.rpc,async (...message)=>{seen.push(message);return 'retry';});
  assert.equal((await f.request(fail,wake)).status,503);
  assert.deepEqual(await f.reserve(),[]);
  const expire=()=>f.asScheduler(()=>f.query("update schooltap_overdue_private.deliveries set lease_until=now()-interval '1 second' where id=$1",[wake.event_id]));
  await expire();
  const [retry]=await f.reserve();
  assert.equal(wake.event_id,retry.event_id);
  assert.notEqual(wake.proof,retry.proof);
  assert.equal((await f.request(fail,wake)).status,403);
  const newer='fixture-rotated-'+randomUUID();
  const removed=overdueHandler(f.rpc,async (...message)=>{
    seen.push(message);
    await f.query('update schooltap_guardian.devices set token=$1 where id=$2',[newer,phone.id]);
    return 'unregistered';
  });
  assert.equal((await f.request(removed,retry)).status,503);
  await expire();
  const [third]=await f.reserve();
  const success=overdueHandler(f.rpc,async (...message)=>{seen.push(message);return 'sent';});
  assert.equal((await f.request(success,third)).status,204);
  assert.equal(seen[2][0].token,newer);
  assert.equal(new Set(seen.map(message=>message[2])).size,1);
  for(const role of ['anon','authenticated','service_role']) {
    await f.db.exec('set role '+role);
    await assert.rejects(f.query('select * from schooltap_overdue_private.config'),{code:'42501'});
    await assert.rejects(f.query('select * from schooltap_overdue_private.reserve()'),{code:'42501'});
    if(role!=='service_role') {
      await assert.rejects(f.rpc('schooltap_overdue_take',{p_event:wake.event_id,p_hash:hash(wake.proof)}),{code:'42501'});
      await assert.rejects(f.query('select * from schooltap_overdue_private.deliveries'),{code:'42501'});
    }
  }
});

test('deployed overdue adapter serializes an app-owned FCM HTTP v1 message for the correct family', async t => {
  const f=await fixture(t), phone=await f.device('en');
  await f.age(await f.board(),62*minute);
  const [wake]=await f.reserve();
  const keys=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',hash:'SHA-256',modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1])},true,['sign','verify']);
  const pem=Buffer.from(await crypto.subtle.exportKey('pkcs8',keys.privateKey)).toString('base64');
  const env={SUPABASE_URL:'https://school-test.invalid',SUPABASE_SERVICE_ROLE_KEY:'fixture-only',
    SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON:JSON.stringify({project_id:'test-school',client_email:'qa@test-school.iam.gserviceaccount.com',
      private_key:'-----BEGIN PRIVATE KEY-----\n'+pem+'\n-----END PRIVATE KEY-----'})};
  const originalDeno=globalThis.Deno, originalFetch=globalThis.fetch, packets=[];
  let endpoint;
  try {
    globalThis.Deno={env:{get:key=>env[key]},serve:entry=>{endpoint=entry;}};
    globalThis.fetch=async (url,init)=>{
      const path=new URL(url);
      if (path.hostname==='school-test.invalid') {
        assert.equal(init.headers.apikey,env.SUPABASE_SERVICE_ROLE_KEY);
        const name=path.pathname.replace('/rest/v1/rpc/','');
        return Response.json(await f.rpc(name,JSON.parse(init.body)));
      }
      if(path.href==='https://oauth2.googleapis.com/token') {
        assert.equal(init.method,'POST');
        return Response.json({access_token:'fixture-oauth',expires_in:3600});
      }
      assert.equal(path.href,'https://fcm.googleapis.com/v1/projects/test-school/messages:send');
      assert.equal(init.headers.Authorization,'Bearer fixture-oauth');
      packets.push(JSON.parse(init.body).message);
      return Response.json({name:'projects/test-school/messages/fixture'});
    };
    await import('../functions/guardian-overdue/index.ts');
    assert.equal((await f.request(endpoint,wake)).status,204);
    assert.equal((await f.request(endpoint,wake)).status,403);
    assert.equal(packets.length,1);
    const [message]=packets;
    assert.equal(message.token,phone.token);
    assert.equal(message.android.restricted_package_name,'kr.schooltap.parent');
    assert.equal(message.android.priority,'HIGH');
    assert.ok(parseInt(message.android.ttl,10)>0 && parseInt(message.android.ttl,10)<=780);
    assert.deepEqual(message.data,{v:'1',event:'NO_ALIGHT_1H',event_id:hash('SchoolTap/no-alight/v1/'+wake.event_id),
      lang:'en',binding_id:phone.id,child_ref:hash(phone.id+':'+f.child)});
    assert.equal(message.notification,undefined);
  } finally {
    globalThis.fetch=originalFetch;
    if (originalDeno===undefined) delete globalThis.Deno;
    else globalThis.Deno=originalDeno;
  }
});
