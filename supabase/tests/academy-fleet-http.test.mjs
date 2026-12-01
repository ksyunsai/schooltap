import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';

test('native fleet requires the director separately from the public gateway and scopes requests at the server',async()=>{
  const previousDeno=globalThis.Deno, previousFetch=globalThis.fetch;
  const key='synthetic-service', director='sth1_'+'a'.repeat(64);
  globalThis.Deno={env:{get:name=>({SUPABASE_URL:'https://fleet.invalid',SUPABASE_SERVICE_ROLE_KEY:key})[name]},serve(){}};
  const {handle}=await import('../functions/academy-fleet/index.ts');
  const calls=[];let result={students:[],rides:[]};
  globalThis.fetch=async(url,opts)=>{
    assert.equal(url.href,'https://fleet.invalid/rest/v1/rpc/schooltap_hq_director_fleet');
    assert.equal(opts.headers.apikey,key);
    const args=JSON.parse(opts.body);
    assert.equal(args.p_hash,createHash('sha256').update(director).digest('hex'));
    calls.push(args);return Response.json(result);
  };
  function send(body,cap=director,extra={}) {
    return handle(new Request('https://fleet.invalid/academy-fleet',{method:'POST',headers:{
      'Content-Type':'application/json',Authorization:'Bearer fixture-public-gateway','X-SchoolTap-Director':cap,...extra},body:JSON.stringify(body)}));
  }
  try{
    assert.equal((await send({action:'director_dashboard'},'')).status,403);
    assert.equal((await send({action:'director_dashboard'},director,{Origin:'https://untrusted.invalid'})).status,403);
    assert.equal((await send({action:'director_dashboard',school_id:'another-school'})).status,400);
    assert.equal((await send({action:'issue_admin'})).status,400);
    assert.equal((await send({action:'director_vehicle_code',vehicle_id:'BUS-03'})).status,400);
    assert.equal(calls.length,0);
    assert.deepEqual(await (await send({action:'director_dashboard'})).json(),result);
    result={vehicle_id:'BUS-02',expires_at:'2026-12-01T00:10:00Z'};
    const {code}=await (await send({action:'director_vehicle_code',vehicle_id:'BUS-02'})).json();
    assert.match(code,/^[A-HJKMNP-Z2-9]{4}$/);
    assert.equal(calls.at(-1).p_code_hash,createHmac('sha256',key).update('schooltap-short-code/v1/STAP'+code).digest('hex'));
    assert.equal(calls.at(-1).p_vehicle_id,'BUS-02');
    const id='STU-'+randomUUID(), req=randomUUID();
    result={id};
    assert.equal((await send({action:'director_add_student',name:' Child ',stop:' West ',request_id:req,vehicle_id:'BUS-01'})).status,200);
    assert.deepEqual([calls.at(-1).p_name,calls.at(-1).p_stop,calls.at(-1).p_request_id],['Child','West',req]);
    result={error:'on_board'};
    assert.equal((await send({action:'director_set_vehicle',student_id:id,previous_vehicle:'BUS-01',vehicle_id:'BUS-02'})).status,422);
    assert.equal(calls.at(-1).p_student_id,id);
    assert.equal(calls.at(-1).p_previous_vehicle,'BUS-01');
    result={error:'denied'};
    assert.equal((await send({action:'director_dashboard'})).status,403);
  } finally {
    globalThis.fetch=previousFetch;
    if(previousDeno===undefined) delete globalThis.Deno;
    else globalThis.Deno=previousDeno;
  }
});
