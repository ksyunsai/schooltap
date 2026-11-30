import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createVehicleGps } from '../supabase/functions/vehicle-gps/handler.ts';

const trip = 'e27dfad1-fbba-4281-8b41-a69f3152b66e';
const now = 1740000000000;
const vehicle = 'stv1_' + 'a'.repeat(64);
const credentialHash = createHash('sha256').update(vehicle).digest('hex');
const sample = { action: 'sample', trip_id: trip, lat: 37.5, lon: 127.1, accuracy: 10, at: now };
const claim = { event_id: 'eea731c4-8272-42a0-9c8f-1588ba6717a0', lease_id: '636405d1-1b63-4802-a4c9-e3ccaa1b3a33',
  binding_id: '9d9d378b-2450-4918-bde6-b5a4b3b5d6f9', token: 'fake-token', child_id: 'fake-child-id', lang: 'ko', expires_at_ms: now + 90000 };
function request(payload, options = {}) {
  return new Request('https://test.invalid/vehicle-gps', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + vehicle, Origin: 'https://ksyunsai.github.io', 'Content-Type': 'application/json', ...options.headers },
    body: JSON.stringify(payload),
  });
}
function create({ status = 'ok', claims = [], deliver = async () => 'sent', waitUntil } = {}) {
  const calls = [], pushes = [];
  const handle = createVehicleGps({ now: () => now, waitUntil,
    async rpc(name, args) {
      calls.push([name, args]);
      if (name === 'schooltap_vehicle_gps') return {status, direction:'PICKUP', student_name:'private', vehicle_id:'private' };
      if (name === 'schooltap_gps_claim') return claims;
      return true;
    },
    async send(...args) { pushes.push(args); return deliver(...args); },
  });
  return { calls, pushes, handle };
}

test('rejects untrusted requests and malformed coordinates before accessing database', async () => {
  const { handle, calls } = create();
  for (const [req, code] of [
    [request(sample, {headers:{Origin:'https://bad.invalid'}}),403],
    [request(sample, {headers:{Authorization:'Bearer not-a-vehicle'}}),401],
    [request(sample, {headers:{'Content-Type':'text/plain'}}),415],
    [request({...sample, lat:91}),400],
    [request({...sample, lon:181}),400],
    [request({...sample, accuracy:-1}),400],
    [request({...sample, at:'1740000000000'}),400],
    [request({...sample, trip_id:'not-a-uuid'}),400],
    [request({...sample, school_id:'arbitrary'}),400],
    [request({...sample, token:'x'.repeat(512)}),413],
  ]) assert.equal((await handle(req)).status, code);
  assert.equal(calls.length, 0);
  const preflight = await handle(new Request('https://test.invalid',{method:'OPTIONS', headers:{ Origin:'https://ksyunsai.github.io' }}));
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'),'https://ksyunsai.github.io');
});

test('start and end use vehicle-only RPC and expose minimal receipts', async () => {
  const { handle, calls } = create();
  const start = await handle(request({action:'start',trip_id:trip, direction:'pickup'}));
  assert.deepEqual(await start.json(),{status:'ok',trip_id:trip,direction:'PICKUP'});
  const end = await handle(request({action:'end', trip_id:trip}));
  assert.equal(end.status,200);
  assert.deepEqual(calls,[['schooltap_vehicle_gps',{p_action:'start',p_trip:trip,p_direction:'PICKUP',p_hash:credentialHash}],
    ['schooltap_vehicle_gps',{p_action:'end',p_trip:trip,p_hash:credentialHash}]]);
});

test('sends localized native alerts only to recipients leased for the authenticated trip', async () => {
  const english = {...claim, binding_id:crypto.randomUUID(), event_id:crypto.randomUUID(), lang:'en',token:'fake-other'};
  const {handle,calls,pushes} = create({claims:[claim,english]});
  const res = await handle(request(sample));
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{status:'ok',trip_id:trip,direction:'PICKUP'});
  assert.deepEqual(calls[0][1],{p_hash:credentialHash,p_action:'sample',p_trip:trip,p_lat:37.5,p_lon:127.1,p_accuracy:10,p_at:now});
  assert.deepEqual(calls[1],['schooltap_gps_claim',{p_hash:credentialHash,p_trip:trip}]);
  for (const row of [claim,english]) {
    const push = pushes.find(([target])=>target.binding_id===row.binding_id);
    assert.deepEqual(push[0],{binding_id:row.binding_id,token:row.token,lang:row.lang});
    assert.equal(push[4],createHash('sha256').update(row.binding_id + ':' + row.child_id).digest('hex'));
    assert.equal(push[1],'APPROACHING_10M'); assert.match(push[2],/^[0-9a-f]{64}$/); assert.equal(push[3],90);
    assert(calls.some(([name,args])=>name==='schooltap_gps_finish' && args.p_event===row.event_id && args.p_lease===row.lease_id && args.p_sent));
  }
  assert.notEqual(pushes[0][2],pushes[1][2]);
});

test('retries use stable notification IDs, release transient failures and compare-and-clear unregistered tokens', async () => {
  for (const outcome of ['retry','unregistered']) {
    const {handle,calls,pushes}=create({status:'ignored',claims:[claim],deliver:async()=>outcome});
    await handle(request(sample)); await handle(request(sample));
    assert.equal(pushes[0][2],pushes[1][2]);
    assert.equal(calls.filter(([name,args])=>name==='schooltap_gps_finish' && !args.p_sent).length,2);
    assert.equal(calls.filter(([name,args])=>name==='schooltap_guardian_drop_token' && args.p_device_id===claim.binding_id && args.p_token===claim.token).length,outcome==='unregistered'?2:0);
  }
});

test('stale approach events and unauthorized or ended trips cannot initiate a push', async () => {
  const expired=create({claims:[{...claim,expires_at_ms:now-1}]});
  await expired.handle(request(sample)); assert.equal(expired.pushes.length,0);
  for (const [status,code] of [['denied',403],['invalid',400],['inactive',409],['busy',409],['mystery',503]]) {
    const api=create({status,claims:[claim]});
    assert.equal((await api.handle(request(sample))).status,code);
    assert.equal(api.calls.length,1); assert.equal(api.pushes.length,0);
  }
});

test('a slow push is retained as background work without blocking GPS acknowledgement', async () => {
  let resolveSend, work;
  const barrier=new Promise(resolve=>{resolveSend=resolve;});
  const api=create({claims:[claim],deliver:()=>barrier,waitUntil:task=>{work=task;}});
  const res=await api.handle(request(sample));
  assert.equal(res.status,200); assert(work instanceof Promise);
  assert(!api.calls.some(([name])=>name==='schooltap_gps_finish'));
  resolveSend('sent'); await work;
  assert(api.calls.some(([name,args])=>name==='schooltap_gps_finish' && args.p_sent));
});

async function fakeAccount() {
  const key = await crypto.subtle.generateKey({ name:'RSASSA-PKCS1-v1_5', modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256' }, true, ['sign','verify']);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8',key.privateKey);
  const private_key = '-----BEGIN PRIVATE KEY-----\n' + Buffer.from(pkcs8).toString('base64') + '\n-----END PRIVATE KEY-----';
  return JSON.stringify({project_id:'fake-test',client_email:'test@fake-test.iam.gserviceaccount.com',private_key});
}

test('FCM HTTP v1 payload is private and recognized by the installed native app', async () => {
  const { createGuardianFcm } = await import('../supabase/functions/_shared/guardian-fcm.ts');
  const messages = [];
  const sender = createGuardianFcm(await fakeAccount(),async (url,init) => {
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({access_token:'fake-oauth-token',expires_in:3600});
    assert.equal(url,'https://fcm.googleapis.com/v1/projects/fake-test/messages:send');
    messages.push(JSON.parse(init.body).message);
    return Response.json({name:'test-message'});
  },()=>now);
  const api = create({claims:[claim],deliver:sender});
  await api.handle(request(sample));
  const m = messages[0];
  assert.equal(m.android.restricted_package_name,'kr.schooltap.parent'); assert.equal(m.android.ttl,'90s');
  assert.deepEqual(Object.keys(m.data).sort(),['binding_id','child_ref','event','event_id','lang','v']);
  assert.equal(m.data.v,'1'); assert.equal(m.data.lang,'ko');
  assert.equal(m.data.binding_id,claim.binding_id); assert.match(m.data.event_id,/^[0-9a-f]{64}$/);
  assert.match(m.data.child_ref,/^[0-9a-f]{64}$/); assert.equal(m.data.event,'APPROACHING_10M');
  assert(!JSON.stringify(m).includes('fake-child-id')); assert.equal(m.notification,undefined);
  await sender(claim,'BOARD',m.data.event_id,300);
  assert(!('child_ref' in messages[1].data));
});

test('deployed Deno adapter forwards the recipient-scoped child reference down to the FCM wire', async () => {
  const account = await fakeAccount();
  const env = {SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'fake-service-key',SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON:account};
  const originalFetch=globalThis.fetch, originalDeno=globalThis.Deno;
  const now=Date.now(), messages=[];
  let endpoint;
  try {
    globalThis.Deno={env:{get:name=>env[name]},serve:handler=>{endpoint=handler;}};
    globalThis.fetch=async (url,init)=>{
      const path = new URL(url);
      if (path.hostname === 'db.invalid') {
        const args=JSON.parse(init.body);
        assert.equal(init.headers.apikey,'fake-service-key');
        switch (path.pathname) {
          case '/rest/v1/rpc/schooltap_vehicle_gps':
            assert.equal(args.p_hash,credentialHash); return Response.json({status:'ok',direction:'PICKUP'});
          case '/rest/v1/rpc/schooltap_gps_claim': return Response.json([{...claim,expires_at_ms:now+120000}]);
          case '/rest/v1/rpc/schooltap_gps_finish': assert.equal(args.p_sent,true); return Response.json(true);
        }
      }
      if (path.hostname==='oauth2.googleapis.com') return Response.json({access_token:'fake-access',expires_in:3600});
      if (path.hostname==='fcm.googleapis.com') { messages.push(JSON.parse(init.body).message); return Response.json({name:'fake'}); }
      throw Error('Unexpected outbound request in mock');
    };
    await import('../supabase/functions/vehicle-gps/index.ts');
    const response=await endpoint(request({...sample,at:now}));
    assert.equal(response.status,200); assert.equal(messages.length,1);
    assert.equal(messages[0].data.child_ref,createHash('sha256').update(claim.binding_id+':'+claim.child_id).digest('hex'));
    assert.equal(messages[0].data.event,'APPROACHING_10M');
  } finally {
    globalThis.fetch=originalFetch;
    if (originalDeno===undefined) delete globalThis.Deno; else globalThis.Deno=originalDeno;
  }
});
