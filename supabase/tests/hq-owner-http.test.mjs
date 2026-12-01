import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";

test("HQ owner HTTP contract keeps owner and device credentials separate",async () => {
  const fetchBefore=globalThis.fetch, denoBefore=globalThis.Deno;
  const project="https://fixture.invalid", key="synthetic-server-key";
  globalThis.Deno={serve(){},env:{get:(k)=>({SUPABASE_URL:project,SUPABASE_SERVICE_ROLE_KEY:key})[k]}};
  const {handle}=await import("../functions/hq-owner/index.ts");
  const user=randomUUID(), session=randomUUID(), school=randomUUID(), principal=randomUUID();
  const jwt="e30."+Buffer.from(JSON.stringify({sub:user,session_id:session})).toString("base64url")+".signed";
  const cap="sth1_"+"b".repeat(64);
  const rpcCalls=[];
  let activationLimit = null;
  let goodAuth=true;
  globalThis.fetch=async (url,opts)=>{
    assert.equal(url.origin,project);
    if (url.pathname==="/auth/v1/user") {
      assert.equal(opts.headers.Authorization,"Bearer "+jwt);
      return goodAuth ? Response.json({id:user,is_anonymous:false,email_confirmed_at:"2026-01-01"}) :
        Response.json({message:"invalid"},{status:401});
    }
    assert.equal(opts.headers.Authorization,"Bearer "+key);
    const args=JSON.parse(opts.body);
    rpcCalls.push({url:url.pathname,args});
    if (url.pathname.endsWith("_activate")) {
      assert.deepEqual(Object.keys(args).sort(),["p_address","p_device","p_hash","p_material"]);
      Object.values(args).forEach(v=>assert.match(v,/^[a-f0-9]{64}$/));
      if (activationLimit) return Response.json(activationLimit);
      return Response.json({credential:cap,school_id:school,school_name:"school",label:"owner"});
    }
    if (url.pathname.endsWith("_director_status")) {
      assert.equal(args.p_hash,createHash("sha256").update(cap).digest("hex"));
      return Response.json({error:"denied"});
    }
    assert.equal(url.pathname,"/rest/v1/rpc/schooltap_hq_owner");
    assert.equal(args.p_user,user); assert.equal(args.p_session,session);
    if(args.p_action==="issue_admin") {
      assert.match(args.p_code_hash,/^[a-f0-9]{64}$/);
      assert.equal(args.p_school,school);
      return Response.json({id:principal,expires_at:"2026-01-01"});
    }
    return Response.json({schools:[],directors:[]});
  };
  const req=(body,bearer,origin)=>handle(new Request(project+"/functions/v1/hq-owner",{
    method:"POST",headers:{"content-type":"application/json",...(bearer?{Authorization:"Bearer "+bearer}:{}),
      ...(origin?{Origin:origin}:{})},body:JSON.stringify(body),
  }));
  try {
    assert.equal((await req({action:"list"})).status,401);
    assert.equal((await req({action:"list"},cap)).status,401);
    assert.equal((await req({action:"list",p_user:user},jwt)).status,400);
    assert.equal((await req({action:"list"},jwt,"https://other.invalid")).status,403);
    assert.equal(rpcCalls.length,0);
    goodAuth=false;
    assert.equal((await req({action:"list"},jwt)).status,401);
    assert.equal(rpcCalls.length,0);
    goodAuth=true;
    const issued=await req({action:"issue_admin",school_id:school,label:"Director"},jwt,"https://ksyunsai.github.io");
    assert.equal(issued.status,200);
    assert.equal(issued.headers.get("Cache-Control"),"no-store");
    assert.equal(issued.headers.get("Access-Control-Allow-Origin"),"https://ksyunsai.github.io");
    const {code}=await issued.json();
    assert.match(code,/^[A-HJKMNP-Z2-9]{4}$/);
    assert.match(code,/[A-Z]/);assert.match(code,/[2-9]/);
    assert.equal((await req({action:"revoke",id:principal},jwt)).status,400);
    const activation=await req({action:"activate_admin",code:code.toLowerCase(),deviceSecret:"x".repeat(43)});
    assert.equal(activation.status,200);
    assert.equal(rpcCalls[0].args.p_code_hash,rpcCalls[1].args.p_hash);
    activationLimit = {error:"rate_limited",retry_after_seconds:17};
    const limited = await req({action:"activate_admin",code,deviceSecret:"x".repeat(43)});
    assert.equal(limited.status,429);
    assert.equal(limited.headers.get("Retry-After"),"17");
    assert.deepEqual(await limited.json(),{error:"rate_limited",retry_after_seconds:17});
    activationLimit = {error:"rate_limited"};
    const legacyLimit = await req({action:"activate_admin",code,deviceSecret:"x".repeat(43)});
    assert.equal(legacyLimit.status,429);
    assert.equal(legacyLimit.headers.get("Retry-After"),null);
    assert.equal((await req({action:"director_status"},cap)).status,403);
    assert.equal((await req({action:"director_status"},jwt)).status,403);
  } finally {
    globalThis.fetch=fetchBefore;
    if(denoBefore===undefined) delete globalThis.Deno;
    else globalThis.Deno=denoBefore;
  }
});

test("director operations derive the school from the bearer and issue codes accepted by the installed apps",async () => {
  const originalFetch=globalThis.fetch, originalDeno=globalThis.Deno;
  const cap="sth1_"+"a".repeat(64), key="synthetic-key";
  globalThis.Deno={serve(){},env:{get:(name)=>({SUPABASE_URL:"https://fixture.invalid",SUPABASE_SERVICE_ROLE_KEY:key})[name]}};
  const {handle}=await import("../functions/hq-owner/index.ts");
  const calls=[];
  let rpcResult={students:[],rides:[]};
  globalThis.fetch=async (url,opts)=>{
    assert.equal(url.pathname,(JSON.parse(opts.body).p_vehicle_id || JSON.parse(opts.body).p_action === "director_dashboard") ? "/rest/v1/rpc/schooltap_hq_director_fleet" : "/rest/v1/rpc/schooltap_hq_director_ops");
    assert.equal(opts.headers.Authorization,"Bearer "+key);
    const args=JSON.parse(opts.body);
    assert.equal(args.p_hash,createHash("sha256").update(cap).digest("hex"));
    calls.push(args);
    return Response.json(rpcResult);
  };
  const call=(body,token=cap)=>handle(new Request("https://fixture.invalid",{
    method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(body),
  }));
  try {
    assert.equal((await call({action:"director_dashboard",school_id:randomUUID()})).status,400);
    assert.equal((await call({action:"director_vehicle_code"},"sta1_"+"a".repeat(64))).status,403);
    assert.equal(calls.length,0);
    assert.deepEqual(await (await call({action:"director_dashboard"})).json(),rpcResult);
    const request=randomUUID(), student="STU-"+randomUUID();
    rpcResult={id:student};
    await call({action:"director_add_student",name:" Test ",stop:" ",request_id:request});
    assert.equal(calls.at(-1).p_request_id,request);
    assert.equal(calls.at(-1).p_name,"Test");
    assert.equal(calls.at(-1).p_stop,"");
    await call({action:"director_bind_tag",student_id:student,uid:"04:aa:b5:09",replace:false});
    assert.equal(calls.at(-1).p_uid,"04AAB509");
    assert.equal(calls.at(-1).p_action,"director_bind_tag");
    await call({action:"director_bind_tag",student_id:student,uid:"04:aa:b5:09",replace:true});
    assert.equal(calls.at(-1).p_action,"director_replace_tag");
    rpcResult={expires_at:"2026-01-01T00:10:00Z"};
    for (const payload of [{action:"director_guardian_code",student_id:student},{action:"director_vehicle_code"}]) {
      const {code,expires_at}=await (await call(payload)).json();
      assert.equal(expires_at,rpcResult.expires_at);
      assert.match(code,/^[A-HJKMNP-Z2-9]{4}$/);
      assert.equal(calls.at(-1).p_code_hash,createHmac("sha256",key).update("schooltap-short-code/v1/STAP"+code).digest("hex"));
    }
    for (const payload of [{action:"director_add_student",name:"Bus two",stop:"",request_id:request,vehicle_id:"BUS-02"},
      {action:"director_vehicle_code",vehicle_id:"BUS-02"},
      {action:"director_set_vehicle",student_id:student,vehicle_id:"BUS-02",previous_vehicle:"BUS-01"}]) {
      assert.equal((await call(payload)).status,200);
      assert.equal(calls.at(-1).p_vehicle_id,"BUS-02");
    }
    assert.equal(calls.at(-1).p_previous_vehicle,"BUS-01");
    assert.equal((await call({action:"director_vehicle_code",vehicle_id:"BUS-99"})).status,400);
    assert.equal((await call({action:"director_set_vehicle",student_id:student,vehicle_id:"BUS-02"})).status,400);
    rpcResult={error:"denied"};
    assert.equal((await call({action:"director_dashboard"})).status,403);
  } finally {
    globalThis.fetch=originalFetch;
    if(originalDeno===undefined) delete globalThis.Deno; else globalThis.Deno=originalDeno;
  }
});
