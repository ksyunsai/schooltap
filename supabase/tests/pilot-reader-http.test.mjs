import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

test('pilot reader dispatches the saved event after the authenticated write and preserves pending delivery',async () => {
  let handler, pushStatus = 503, record = {status:'saved',at:Date.now(),ride_id:'nfc-test-event',event:'BOARD'};
  const calls = [];
  const base='https://example.invalid', env={SUPABASE_URL:base,SUPABASE_SERVICE_ROLE_KEY:'service-test'};
  const code=stripTypeScriptTypes(await readFile(new URL('../functions/pilot-reader-scan/index.ts',import.meta.url),'utf8'));
  const vehicle='stv1_'+'a'.repeat(64);
  runInNewContext(code,{
    Deno:{serve: fn=>{handler=fn;},env:{get:k=>env[k]}},crypto,Response,Request,URL,Uint8Array,AbortSignal,TextEncoder,TextDecoder,
    fetch:async (target,options)=>{
      const {pathname}=new URL(target);
      const payload=JSON.parse(options.body); calls.push(pathname);
      if (pathname.startsWith('/rest/')) {
        assert.equal(options.headers.Authorization,'Bearer service-test');
        assert.match(payload.p_hash,/^[0-9a-f]{64}$/);
        assert.equal(payload.p_uid,'01020304');
        return Response.json(record);
      }
      assert.equal(options.headers.Authorization,'Bearer '+vehicle);
      assert.equal(payload.ride_id,record.ride_id);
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
  assert.deepEqual(calls,['/rest/v1/rpc/schooltap_pilot_record_scan','/functions/v1/guardian-reader-tap']);
  pushStatus=200;
  assert.equal((await (await handler(request())).json()).push,'accepted');
  record={status:'duplicate'};
  const before=calls.length;
  assert.equal((await (await handler(request())).json()).status,'duplicate');
  assert.equal(calls.length,before+1);
});
