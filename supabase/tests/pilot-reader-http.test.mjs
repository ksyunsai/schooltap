import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

test('pilot reader dispatches the saved event after the authenticated write and preserves pending delivery',async () => {
  const school='ST-HQ-c6264979-5099-42ea-a8d6-72b31b2eb884';
  let handler, pushStatus = 503, record = {status:'saved',at:Date.now(),ride_id:'nfc-test-event',event:'BOARD',school_id:school,vehicle_id:'BUS-01'};
  const calls = [];
  let deliveryGate, background;
  Object.assign(record,{student_name:'이소이',phrase_idx:8});
  const base='https://example.invalid', env={SUPABASE_URL:base,SUPABASE_SERVICE_ROLE_KEY:'service-test'};
  const code=stripTypeScriptTypes(await readFile(new URL('../functions/pilot-reader-scan/index.ts',import.meta.url),'utf8'));
  const vehicle='stv1_'+'a'.repeat(64);
  runInNewContext(code,{
    Deno:{serve: fn=>{handler=fn;},env:{get:k=>env[k]}},crypto,Response,Request,URL,ReadableStream,EdgeRuntime:{waitUntil:p=>{background=p;}},Uint8Array,AbortSignal,TextEncoder,TextDecoder,
    fetch:async (target,options)=>{
      const {pathname}=new URL(target);
      const payload=JSON.parse(options.body); calls.push(pathname);
      if (pathname.startsWith('/rest/')) {
        assert.equal(options.headers.Authorization,'Bearer service-test');
        assert.match(payload.p_hash,/^[0-9a-f]{64}$/);
        if (pathname.endsWith('/schooltap_vehicle_reader_bind')) {
          assert.equal(payload.p_school,school);
          return Response.json({status:'ok',school_id:school,vehicle_id:'BUS-01'});
        }
        if (pathname.endsWith('/schooltap_vehicle_reader_disconnect')) {
          assert.deepEqual(Object.keys(payload),['p_hash']);
          return Response.json({status:'ok'});
        }
        if (pathname.endsWith('/schooltap_vehicle_reader_status')) {
          assert.equal(Object.keys(payload).length,1);
          return Response.json({status:'ok',school_id:school,vehicle_id:'BUS-01',school_name:'Test school'});
        }
        assert.equal(payload.p_uid,'01020304');
        return Response.json(record);
      }
      assert.equal(options.headers.Authorization,'Bearer '+vehicle);
      assert.equal(payload.ride_id,record.ride_id);
      assert.equal(payload.school_id,school);
      if (deliveryGate) await deliveryGate;
      return new Response(null,{status:pushStatus});
    },
  });
  const request = (cred=vehicle,extra={})=>new Request(base,{method:'POST',
    headers:{Authorization:'Bearer '+cred,'Content-Type':'application/json'},
    body:JSON.stringify({uid:'01020304',request_id:crypto.randomUUID(),direction:'PICKUP',...extra})});
  assert.equal((await handler(request('bogus'))).status,401);
  assert.equal((await handler(request(vehicle,{extra:1}))).status,400);
  assert.deepEqual(calls,[]);
  assert.equal((await (await handler(request())).json()).push,'pending');
  assert.deepEqual(calls,['/rest/v1/rpc/schooltap_vehicle_record_scan','/functions/v1/guardian-reader-tap']);
  const status=await handler(new Request(base,{method:'POST',headers:{Authorization:'Bearer '+vehicle,'Content-Type':'application/json'},
    body:JSON.stringify({action:'status'})}));
  assert.equal((await status.json()).school_id,school);
  const readerAction = body => handler(new Request(base,{method:'POST', headers:{
    Authorization:'Bearer '+vehicle,'Content-Type':'application/json'},body:JSON.stringify(body)}));
  assert.equal((await (await readerAction({action:'bind',school_id:school})).json()).school_id,school);
  assert.deepEqual(await (await readerAction({action:'disconnect'})).json(),{status:'ok'});
  assert.equal((await readerAction({action:'disconnect',vehicle_id:'another vehicle'})).status,400);
  pushStatus=200;
  assert.equal((await (await handler(request())).json()).push,'accepted');
  const streamRequest = () => {
    const req=request(); req.headers.set('Accept','application/x-ndjson'); return req;
  };
  let release;
  deliveryGate=new Promise(resolve=>{ release=resolve; });
  const response=await handler(streamRequest());
  assert.match(response.headers.get('Content-Type'),/^application\/x-ndjson/);
  const reader=response.body.getReader();
  const line=async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).trim());
  const first=await line();
  assert.deepEqual(first,{status:'saved',event:'BOARD',at:record.at,student_name:'이소이',phrase_idx:8,push:'pending'});
  release();
  assert.deepEqual(await line(),{...first,push:'accepted'});
  assert.equal((await reader.read()).done,true);
  await background;
  deliveryGate=new Promise(resolve=>{ release=resolve; });
  const disconnected=await handler(streamRequest());
  const pendingReader=disconnected.body.getReader();
  await pendingReader.read();
  await pendingReader.cancel();
  release();
  await background;
  deliveryGate=null;
  pushStatus=503;
  const lines=(await (await handler(streamRequest())).text()).trim().split('\n').map(row=>JSON.parse(row));
  assert.deepEqual(lines,[first,first]);
  record.has_guardian=false;
  const checks=calls.length;
  assert.deepEqual(await (await handler(streamRequest())).json(),{...first,push:'not_linked'});
  assert.equal(calls.length,checks+1);
  record={status:'duplicate',student_name:'Must stay private',phrase_idx:2};
  const before=calls.length;
  assert.deepEqual(await (await handler(streamRequest())).json(),{status:'duplicate'});
  assert.equal(calls.length,before+1);
});
